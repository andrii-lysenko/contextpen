/**
 * The canvas page in a real browser, keeping the person's work: Claude's commands wait for their drag, opening a
 * canvas doesn't write it, two tabs and a hub that goes away lose nothing, a reload offers back what didn't
 * save, Send carries the selection, and Send stays on screen at every width. ⌘↵ leaves Excalidraw its own
 * uses, and Send's popover closes as a popover does and gives the canvas its keys back. Claude's moves keep
 * bent arrows bent and take a frame's arrows along, things put in a frame go in rows inside it, and a name
 * that's taken is said so. A canvas that can't open says why, and one waiting for the hub opens when it's
 * back; a Send's wait speaks for that Send only; a Mermaid diamond has room for its words, and Claude's
 * answers say words as they were written. A Restore offer waits for its answer, a Send given back says so,
 * a frame holds what the change leaves, and a tab back on the hub's line takes in what its file got meanwhile
 * before it saves. A picture deleted and brought back (Undo, another tab, a file that lost its data) is in the
 * file with its data again. Runs Chrome headless through playwright-core (the tests' own dependency); skipped where
 * there's no Chrome.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const PORT = 44_000 + Math.floor(Math.random() * 900);
const HUB = `http://127.0.0.1:${PORT}`;
const HOME = mkdtempSync(join(tmpdir(), "contextpen-canvas-"));
mkdirSync(join(HOME, "user"), { recursive: true });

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
const until = async (check, what, ms = 10_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail(`Timed out waiting for ${what}`);
};

const startHub = async () => {
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(PORT), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: join(HOME, "data"), HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${HUB}/api/health`)).ok, "the hub to start");
};
const hubDown = () => !hub || hub.exitCode !== null || hub.signalCode !== null;
const stopHub = async () => {
	if (hubDown()) return;
	const exited = once(hub, "exit");
	hub.kill();
	await exited;
};
/** The hub back after a test that stopped it, if it isn't: a second one would leave this one running, untracked. */
const hubBack = () => (hubDown() ? startHub().catch(() => {}) : null);

before(async () => {
	if (!chromium) return;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	} catch (error) {
		why = `no Chrome to run (${String(error.message).split("\n")[0]})`;
		return;
	}
	await startHub();
});

after(async () => {
	await browser?.close();
	await stopHub();
	rmSync(HOME, { recursive: true, force: true });
});

/** A canvas file of its own project, as Claude opens one. */
const newCanvas = async (name) => {
	const cwd = join(HOME, name);
	mkdirSync(cwd, { recursive: true });
	const { data } = await call("/api/boards", { target: "canvas", file: `${name}.excalidraw`, cwd });
	return data;
};
/** The canvas's page, once its scene is in and it's on the hub's line. */
const openPage = async (context, board) => {
	const page = await context.newPage();
	await page.goto(board.open);
	await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
	return page;
};
const command = (board, cmd) => call("/api/command", { board: board.id, cmd });
const fileOf = (board) => JSON.parse(readFileSync(board.file, "utf8"));
/** The live elements of a page's scene, as the test needs them. */
const aliveOn = (page) =>
	page.evaluate(() =>
		window.__canvas
			.scene()
			.filter((element) => !element.isDeleted)
			.map((element) => ({ id: element.id, type: element.type, x: element.x, y: element.y, width: element.width, height: element.height, text: element.text, ref: element.customData?.contextpen?.ref }))
	);
/** The view at the canvas's origin, unzoomed, so the pointer's moves are the canvas's own. */
const atOrigin = (page) => page.evaluate(() => window.__canvas.live.api.updateScene({ appState: { scrollX: 0, scrollY: 0, zoom: { value: 1 } } }));
/** A box as the person draws one, with the rectangle tool. */
const drawBox = async (page, x, y, width, height) => {
	await page.locator('[data-testid="toolbar-rectangle"]').click({ force: true });
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + width, y + height, { steps: 8 });
	await page.mouse.up();
};
/** The person's own box, put in by the page as a drawing would, copied from a box on the canvas. */
const personBox = (page, id, x, y) =>
	page.evaluate(
		([id, x, y]) => {
			const { live, scene } = window.__canvas;
			const model = scene().find((element) => element.type === "rectangle" && !element.isDeleted);
			const box = { ...model, id, x, y, version: 1, versionNonce: 11, seed: 7, boundElements: null, customData: undefined, updated: Date.now() };
			live.api.updateScene({ elements: [...scene(), box], captureUpdate: "IMMEDIATELY" });
		},
		[id, x, y]
	);

test("Claude's add, change or ink waits for the person's drag to end: the box they're drawing still comes out 300×200", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("gesture");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [80, 120] }] })).status, 200);
		await atOrigin(page);
		const cases = [
			["add", { type: "canvas", add: [{ text: "Cache" }] }],
			["change", { type: "canvas", change: [{ id: "api", text: "API gateway", color: "blue" }] }],
			["ink", { type: "draw", kind: "circle", target: "api" }],
		];
		for (const [index, [what, cmd]] of cases.entries()) {
			// Right of Excalidraw's style panel, which shows on the left while a tool's picked.
			const x = 300 + index * 320;
			const y = 480;
			await page.locator('[data-testid="toolbar-rectangle"]').click({ force: true });
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x + 60, y + 40, { steps: 4 });
			let answered = false;
			const answer = command(board, cmd).then((result) => {
				answered = true;
				return result;
			});
			await page.waitForTimeout(400);
			assert.equal(answered, false, `Claude's ${what} waits while the person draws`);
			await page.mouse.move(x + 300, y + 200, { steps: 10 });
			await page.mouse.up();
			const { status, data } = await answer;
			assert.equal(status, 200, `${what}: ${JSON.stringify(data)}`);
			const drawn = (await aliveOn(page)).filter((element) => element.type === "rectangle" && Math.abs(element.x - x) < 2 && Math.abs(element.y - y) < 2);
			assert.deepEqual(
				drawn.map((element) => [Math.round(element.width), Math.round(element.height)]),
				[[300, 200]],
				`the box drawn while Claude's ${what} came in`
			);
		}
		// The person's three boxes get their ids once they're done, and reach the file.
		await until(
			async () =>
				fileOf(board).elements.filter(
					(element) => element.type === "rectangle" && Math.round(element.width) === 300 && Math.round(element.height) === 200 && /^r\d+$/.test(element.customData?.contextpen?.ref ?? "")
				).length === 3,
			"the three boxes in the file with their ids"
		);
	} finally {
		await context.close();
	}
});

test("Claude doesn't scroll the canvas from under the person: right after they touch it, the toast offers to show what it added", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("show");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [200, 200] }] })).status, 200);
		await atOrigin(page);
		const scroll = () => page.evaluate(() => [Math.round(window.__canvas.live.api.getAppState().scrollX), Math.round(window.__canvas.live.api.getAppState().scrollY)]);
		// The person clicks on the canvas just as Claude adds something far out of view.
		await page.mouse.click(700, 600);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "far", text: "Far away", at: [4000, 3000] }] })).status, 200);
		await page.waitForTimeout(600);
		assert.deepEqual(await scroll(), [0, 0], "the view stays where the person had it");
		const show = page.locator(".contextpen-toast.on button", { hasText: "Show" });
		await show.waitFor();
		assert.match(await page.locator(".contextpen-toast").textContent(), /Claude added box "Far away"/);
		await show.click();
		await until(async () => (await scroll())[0] < -3000, "the view to go to it");
		// Left alone a while, the view follows what Claude adds.
		await page.waitForTimeout(1600);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "back", text: "Back home", at: [0, 0] }] })).status, 200);
		await until(async () => (await scroll())[0] > -1000, "the view to follow Claude");
	} finally {
		await context.close();
	}
});

test("the file changed outside the tab while the person drags a box: the change comes in, and the drag isn't lost", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("outside");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [300, 200] }, { id: "db", text: "Postgres", at: [300, 500] }] })).status, 200);
		await atOrigin(page);
		await page.waitForTimeout(800);
		// The person picks up the box and holds it.
		await page.mouse.move(380, 235);
		await page.mouse.down();
		await page.mouse.move(480, 235, { steps: 6 });
		// Meanwhile the file changes on disk (git, an editor): a box of its own.
		const file = fileOf(board);
		const db = file.elements.find((element) => element.customData?.contextpen?.ref === "db");
		file.elements.push({ ...db, id: "from-git", x: 800, y: 500, boundElements: null, customData: { contextpen: { ref: "r40" } }, version: 1, versionNonce: 5 });
		writeFileSync(board.file, JSON.stringify(file, null, "\t"));
		await page.locator(".contextpen-toast.on", { hasText: "The canvas's file changed outside this tab" }).waitFor({ timeout: 8_000 });
		await page.mouse.move(580, 235, { steps: 6 });
		await page.mouse.up();
		await until(async () => {
			const elements = fileOf(board).elements;
			return elements.some((element) => element.id === "from-git") && elements.find((element) => element.customData?.contextpen?.ref === "api")?.x === 500;
		}, "the file's new box and the person's move both in the file");
		assert.ok((await aliveOn(page)).some((element) => element.id === "from-git"));
	} finally {
		await context.close();
	}
});

test("opening a canvas doesn't write its file", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("quiet");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		let page = await openPage(context, board);
		const drawn = await command(board, {
			type: "canvas",
			add: [{ id: "api", text: "API" }, { id: "db", text: "Postgres", near: "api" }, { from: "api", to: "db", text: "reads" }, { id: "note", shape: "note", text: "Cache this?" }],
		});
		assert.equal(drawn.status, 200);
		await page.waitForTimeout(1000);
		await page.close();
		const written = { text: readFileSync(board.file, "utf8"), at: statSync(board.file).mtimeMs };
		page = await openPage(context, board);
		await page.waitForTimeout(1500);
		assert.equal(statSync(board.file).mtimeMs, written.at, "the file isn't written again");
		assert.equal(readFileSync(board.file, "utf8"), written.text);
	} finally {
		await context.close();
	}
});

test("two tabs: one's save doesn't mark the other's unsaved move as saved; it reaches the file and the other tab", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("two-tabs");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const first = await openPage(context, board);
		// Opened last, the second tab is the one Claude's commands go to.
		const second = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [80, 120] }] })).status, 200);
		await until(async () => (await aliveOn(first)).some((element) => element.ref === "api"), "Claude's box in the first tab");
		// In the first tab the person moves the box, not saved yet (a tab saves 300 ms after a change), as the second saves Claude's next one.
		await Promise.all([
			first.evaluate(() => {
				const { live, scene, find } = window.__canvas;
				const id = find("api").id;
				const moved = scene().map((element) => (element.id === id ? { ...element, x: element.x + 400, version: element.version + 1, versionNonce: element.versionNonce + 1, updated: Date.now() } : element));
				live.api.updateScene({ elements: moved, captureUpdate: "IMMEDIATELY" });
			}),
			second.evaluate(() => window.__canvas.runCommand({ type: "canvas", add: [{ id: "cache", text: "Cache", at: [80, 400] }] })),
		]);
		const apiIn = (elements) => elements.find((element) => (element.ref ?? element.customData?.contextpen?.ref) === "api" && !element.isDeleted);
		await until(async () => {
			const elements = fileOf(board).elements;
			return apiIn(elements)?.x === 480 && elements.some((element) => element.customData?.contextpen?.ref === "cache");
		}, "the move and Claude's new box both in the file");
		await until(async () => apiIn(await aliveOn(second))?.x === 480, "the move in the second tab");
		assert.ok((await aliveOn(first)).some((element) => element.ref === "cache"), "Claude's box in the first tab");
	} finally {
		await context.close();
	}
});

test("Claude can give a new thing the name of one it removed: one element per id, and the other tab keeps the new one", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("same-name");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const first = await openPage(context, board);
		const second = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API" }] })).status, 200);
		await until(async () => (await aliveOn(first)).some((element) => element.ref === "api"), "the box in the first tab");
		assert.equal((await command(board, { type: "canvas", remove: ["api"] })).status, 200);
		const again = await command(board, { type: "canvas", add: [{ id: "api", text: "API v2" }] });
		assert.equal(again.status, 200, JSON.stringify(again.data));
		assert.match(again.data.text, /Ids: api "API v2"/, "Claude still calls it api");
		const copies = await second.evaluate(() => window.__canvas.scene().filter((element) => element.id === "api").map((element) => element.isDeleted));
		assert.deepEqual(copies, [true], "the removed box keeps its id to itself");
		// Changed by its name, the live one changes, not the removed copy.
		assert.equal((await command(board, { type: "canvas", change: [{ id: "api", text: "API v3" }] })).status, 200);
		assert.match((await command(board, { type: "outline" })).data.text, /\[api\] box "API v3"/);
		await until(async () => {
			const words = await first.evaluate(() => window.__canvas.find("api") && window.__canvas.scene().find((element) => element.containerId === window.__canvas.find("api").id && !element.isDeleted)?.text);
			return words === "API v3";
		}, "the new box in the first tab");
	} finally {
		await context.close();
	}
});

test("a Mermaid draft doesn't erase what the person drew while it was parsed", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("mermaid");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [80, 120] }] })).status, 200);
		// Mermaid's code is slow to come, so the person's box surely lands while it's loading.
		await page.route("**/vendor/excalidraw/mermaid.js", async (route) => {
			await new Promise((done) => setTimeout(done, 500));
			await route.continue();
		});
		const result = await page.evaluate(async () => {
			const { live, scene, runCommand } = window.__canvas;
			const job = runCommand({ type: "canvas", mermaid: "flowchart LR\n  A[Start] --> B[Finish]" });
			// The person draws a box while the Mermaid is loaded and parsed.
			await new Promise((done) => setTimeout(done, 150));
			const model = scene().find((element) => element.type === "rectangle" && !element.isDeleted);
			const box = { ...model, id: "person-box", x: 900, y: 600, version: 1, versionNonce: 11, seed: 7, boundElements: null, customData: undefined, updated: Date.now() };
			live.api.updateScene({ elements: [...scene(), box], captureUpdate: "IMMEDIATELY" });
			const answer = await job;
			return { answer, kept: scene().some((element) => element.id === "person-box" && !element.isDeleted) };
		});
		assert.match(result.answer.text, /drew a diagram from Mermaid \(\d+ things\)/);
		assert.equal(result.kept, true, "the person's box is still there");
	} finally {
		await context.close();
	}
});

test("edits made while the hub is away: the tab says so, keeps them, guards leaving, and saves them when it's back", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("offline");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		await atOrigin(page);
		await stopHub();
		await page.waitForFunction(() => !window.__canvas.live.connected, null, { timeout: 15_000 });
		await drawBox(page, 300, 300, 200, 120);
		await page.locator(".contextpen-toast.on", { hasText: "Can't reach the ContextPen hub" }).waitFor();
		const kept = await page.evaluate((id) => JSON.parse(sessionStorage.getItem(`contextpen:canvas:${id}`) ?? "null")?.elements.filter((element) => element.type === "rectangle").length, board.id);
		assert.equal(kept, 1, "the unsaved box kept in the tab's session");
		const guarded = await page.evaluate(() => {
			const leaving = new Event("beforeunload", { cancelable: true });
			dispatchEvent(leaving);
			return leaving.defaultPrevented;
		});
		assert.equal(guarded, true, "leaving asks first");
		await startHub();
		await until(async () => fileOf(board).elements.some((element) => element.type === "rectangle"), "the box saved once the hub's back", 20_000);
		await page.locator(".contextpen-toast.on", { hasText: "Canvas saved" }).waitFor();
		assert.equal(await page.evaluate((id) => sessionStorage.getItem(`contextpen:canvas:${id}`), board.id), null, "nothing kept once it's saved");
		const clean = await page.evaluate(() => {
			const leaving = new Event("beforeunload", { cancelable: true });
			dispatchEvent(leaving);
			return leaving.defaultPrevented;
		});
		assert.equal(clean, false, "saved, leaving asks nothing");
	} finally {
		await context.close();
		await hubBack();
	}
});

test("a save the hub refuses says why, Send won't send the canvas without it, and a reload offers the unsaved box back", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("refused");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		page.on("dialog", (dialog) => dialog.accept());
		await atOrigin(page);
		const saves = `**/api/canvas/${board.id}`;
		await page.route(saves, (route) =>
			route.request().method() === "PUT" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Couldn't write the file." }) }) : route.continue()
		);
		await drawBox(page, 300, 300, 200, 120);
		const told = page.locator(".contextpen-toast.on", { hasText: "Couldn't save the canvas: Couldn't write the file" });
		await told.waitFor();
		assert.doesNotMatch(await told.textContent(), /saves when it's back/, "no promise the hub can't keep");
		// Sent now, Claude would read the file without the box: Send says so, and sends nothing.
		let asked = false;
		page.on("request", (request) => {
			if (request.url().endsWith(`/api/canvas/${board.id}/send`)) asked = true;
		});
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop textarea").fill("does this box fit?");
		await page.locator(".contextpen-pop .go").click();
		await page.locator(".contextpen-toast.on", { hasText: "Not sent: Claude would get the canvas without your latest changes" }).waitFor();
		assert.equal(asked, false, "nothing went to Claude");
		assert.equal(await page.evaluate(() => window.__canvas.live.sending), false);
		await page.reload();
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		await page.unroute(saves);
		assert.equal((await aliveOn(page)).filter((element) => element.type === "rectangle").length, 0, "the file doesn't have it");
		const restore = page.locator(".contextpen-toast.on button", { hasText: "Restore" });
		await restore.waitFor();
		await restore.click();
		await until(async () => (await aliveOn(page)).some((element) => element.type === "rectangle"), "the box back on the canvas");
		await until(async () => fileOf(board).elements.some((element) => element.type === "rectangle"), "the box saved");
	} finally {
		await context.close();
	}
});

test("Send says what Claude gets: with nothing new it waits for a note, and it carries the selection as it is", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("send");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API" }, { id: "db", text: "Postgres", near: "api" }] })).status, 200);
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop", { hasText: "Nothing new since Claude last looked" }).waitFor();
		const go = page.locator(".contextpen-pop .go");
		assert.equal(await go.isDisabled(), true, "nothing to send without a note");
		await page.locator(".contextpen-pop textarea").fill("tidy this up");
		assert.equal(await go.isDisabled(), false);
		await page.locator(".contextpen-pop .cancel").click();

		const ids = await page.evaluate(() => {
			const { live, find } = window.__canvas;
			const ids = [find("api").id, find("db").id];
			live.api.updateScene({ appState: { selectedElementIds: Object.fromEntries(ids.map((id) => [id, true])) } });
			return ids;
		});
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop", { hasText: "Claude gets what you've selected: api, db" }).waitFor();
		assert.equal(await go.isDisabled(), false);
		const sent = page.waitForRequest((request) => request.url().endsWith(`/api/canvas/${board.id}/send`));
		await go.click();
		const body = (await sent).postDataJSON();
		assert.deepEqual([...body.view.selected].sort(), [...ids].sort(), "the selection goes with the Send");
		assert.equal(body.note, "");
	} finally {
		await context.close();
	}
});

/** Where Send and Excalidraw's tools are, and whether Send is the thing under its own middle. */
const layoutOf = (page) =>
	page.evaluate(() => {
		const send = document.querySelector(".contextpen-send");
		const box = send.getBoundingClientRect();
		const under = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
		return {
			send: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
			hit: send.contains(under),
			view: { width: innerWidth, height: innerHeight },
			tools: [...document.querySelectorAll(".App-toolbar .ToolIcon")].map((tool) => Math.round(tool.getBoundingClientRect().left)),
		};
	});
const onScreen = (layout, width) => {
	assert.ok(layout.send.left >= 0 && layout.send.top >= 0 && layout.send.right <= layout.view.width && layout.send.bottom <= layout.view.height, `Send on screen at ${width} px: ${JSON.stringify(layout.send)}`);
	assert.ok(layout.hit, `Send can be pressed at ${width} px`);
	assert.ok(layout.tools.length > 0 && layout.tools.every((left) => left >= 0), `Excalidraw's tools on screen at ${width} px: ${layout.tools}`);
};

test("Send stays on screen and pressable at every width, and Excalidraw's tools too", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("widths");
	const context = await browser.newContext();
	try {
		for (const [width, height] of [
			[1280, 800],
			[820, 800],
			[760, 800],
			[600, 800],
			[480, 800],
			[375, 740],
		]) {
			const page = await context.newPage();
			await page.setViewportSize({ width, height });
			await page.goto(board.open);
			await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
			await page.locator(".contextpen-send").waitFor();
			await page.waitForTimeout(300);
			onScreen(await layoutOf(page), width);
			await page.close();
		}
		// Narrowed past Excalidraw's breakpoint while open: its phone layout comes, with Send at the bottom right.
		const page = await context.newPage();
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(board.open);
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		await page.setViewportSize({ width: 700, height: 800 });
		await page.waitForFunction(() => window.__canvas.live.mobile, null, { timeout: 5_000 });
		await page.waitForTimeout(300);
		onScreen(await layoutOf(page), 700);
	} finally {
		await context.close();
	}
});

/** The key Excalidraw and Send take with Enter: ⌘ on a Mac, Ctrl elsewhere. */
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const focused = (page, selector) => page.evaluate((selector) => Boolean(document.activeElement?.matches(selector)), selector);
const popOpen = async (page) => (await page.locator(".contextpen-pop").count()) > 0;

test("⌘↵ stays Excalidraw's while a text is written or a line is selected; otherwise it opens Send", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("keys");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		const drawn = await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [100, 100] }, { id: "db", text: "Postgres", at: [500, 100] }, { id: "reads", from: "api", to: "db" }] });
		assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
		await atOrigin(page);
		// Writing a text, ⌘↵ finishes it, as it does in Excalidraw, and Send stays shut.
		await page.mouse.dblclick(600, 500);
		await page.locator("textarea.excalidraw-wysiwyg").waitFor();
		await page.keyboard.type("hello");
		await page.keyboard.press(`${MOD}+Enter`);
		await until(async () => (await page.evaluate(() => window.__canvas.live.api.getAppState().editingTextElement)) === null, "the text finished");
		await page.waitForTimeout(200);
		assert.equal(await popOpen(page), false, "Send didn't open over the finished text");
		assert.ok((await aliveOn(page)).some((element) => element.type === "text" && element.text === "hello"));
		// One arrow selected, ⌘↵ edits it, as it does in Excalidraw, and Send stays shut.
		await page.evaluate(() => {
			const { live, find } = window.__canvas;
			document.querySelector(".excalidraw-container").focus();
			live.api.updateScene({ appState: { selectedElementIds: { [find("reads").id]: true } } });
		});
		await page.keyboard.press(`${MOD}+Enter`);
		await until(async () => Boolean(await page.evaluate(() => window.__canvas.live.api.getAppState().editingLinearElement)), "the arrow's editor");
		assert.equal(await popOpen(page), false, "Send didn't open over the arrow's editor");
		await page.keyboard.press("Escape");
		// On the canvas otherwise, ⌘↵ opens Send, ready to write in, said as this computer says it.
		await page.mouse.click(900, 650);
		await page.keyboard.press(`${MOD}+Enter`);
		await page.locator(".contextpen-pop").waitFor();
		await until(() => focused(page, ".contextpen-pop textarea"), "the note's field focused");
		assert.match(await page.locator(".contextpen-pop .go").textContent(), process.platform === "darwin" ? /Send ⌘↵/ : /Send Ctrl\+↵/);
		assert.equal(await page.locator(".contextpen-pop").getAttribute("role"), "dialog");
		assert.ok(await page.locator(".contextpen-pop").getAttribute("aria-label"));
		assert.ok(await page.locator(".contextpen-pop textarea").getAttribute("aria-label"));
		assert.equal(await page.locator(".contextpen-send").getAttribute("aria-haspopup"), "dialog");
		assert.equal(await page.locator(".contextpen-send").getAttribute("aria-expanded"), "true");
		// ⌘↵ in it sends the note.
		const sent = page.waitForRequest((request) => request.url().endsWith(`/api/canvas/${board.id}/send`));
		await page.keyboard.type("tidy this");
		await page.keyboard.press(`${MOD}+Enter`);
		assert.equal((await sent).postDataJSON().note, "tidy this");
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });
		assert.equal(await page.locator(".contextpen-send").getAttribute("aria-expanded"), "false");
	} finally {
		await context.close();
	}
});

test("Send's popover closes on Escape, Cancel or a press outside it, and the canvas has its keys and selection back", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("popover");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [100, 100] }] })).status, 200);
		const tool = () => page.evaluate(() => window.__canvas.live.api.getAppState().activeTool.type);
		/** Keys reach the canvas: R picks the rectangle, and V the selection again. */
		const keysWork = async (what) => {
			await until(() => focused(page, ".excalidraw-container"), `the focus back on the canvas after ${what}`);
			await page.keyboard.press("r");
			await until(async () => (await tool()) === "rectangle", `R to pick the rectangle after ${what}`);
			await page.keyboard.press("v");
			await until(async () => (await tool()) === "selection", `V to pick the selection after ${what}`);
		};
		const selected = () => page.evaluate(() => Object.keys(window.__canvas.live.api.getAppState().selectedElementIds).filter((id) => window.__canvas.live.api.getAppState().selectedElementIds[id]));
		const apiId = await page.evaluate(() => {
			const { live, find } = window.__canvas;
			live.api.updateScene({ appState: { selectedElementIds: { [find("api").id]: true } } });
			return find("api").id;
		});

		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop", { hasText: "Claude gets what you've selected: api" }).waitFor();
		await until(() => focused(page, ".contextpen-pop textarea"), "the note's field focused");
		await page.keyboard.press("Escape");
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });
		assert.deepEqual(await selected(), [apiId], "Escape closed the popover, and left the selection be");
		await keysWork("Escape");

		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor();
		await page.locator(".contextpen-pop .cancel").click();
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });
		await keysWork("Cancel");

		// Escape with the focus on the canvas, not in the popover, closes it too.
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor();
		await page.evaluate(() => document.querySelector(".excalidraw-container").focus());
		await page.keyboard.press("Escape");
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });

		// A press outside closes it; a press on Send toggles it shut, not open again.
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor();
		await page.mouse.click(900, 650);
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });
		await keysWork("a press outside");
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor();
		await page.locator(".contextpen-send").click();
		await page.waitForTimeout(200);
		assert.equal(await popOpen(page), false, "Send pressed again shut it");

		// On Excalidraw's phone layout, Send floats outside the canvas: shut by its own press, the canvas has the keys.
		await page.setViewportSize({ width: 375, height: 740 });
		await page.waitForFunction(() => window.__canvas.live.mobile, null, { timeout: 5_000 });
		await page.locator(".contextpen-bar.mobile .contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor();
		await page.locator(".contextpen-bar.mobile .contextpen-send").click();
		await page.locator(".contextpen-pop").waitFor({ state: "detached" });
		await until(() => focused(page, ".excalidraw-container"), "the focus back on the canvas from the floating Send");
	} finally {
		await context.close();
	}
});

/** Where an element is, by its id or name, and an arrow's points from the canvas's origin. */
const geometry = (page, name) =>
	page.evaluate((name) => {
		const element = window.__canvas.find(name);
		return {
			id: element.id,
			x: element.x,
			y: element.y,
			width: element.width,
			height: element.height,
			frameId: element.frameId,
			points: element.points?.map(([x, y]) => [Math.round(element.x + x), Math.round(element.y + y)]) ?? null,
		};
	}, name);
/** Whether a point is on a box's edge, give or take the arrow's gap. */
const onEdge = ([x, y], box, slack = 12) => {
	const inside = x > box.x + slack && x < box.x + box.width - slack && y > box.y + slack && y < box.y + box.height - slack;
	return !inside && x >= box.x - slack && x <= box.x + box.width + slack && y >= box.y - slack && y <= box.y + box.height + slack;
};

test("Claude moving things keeps a bent arrow's bend and the end at what stayed, and a frame takes its arrows with it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("arrows");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		const drawn = await command(board, {
			type: "canvas",
			add: [
				{ id: "api", text: "API", at: [0, 0] },
				{ id: "db", text: "Postgres", at: [600, 0] },
				{ id: "cache", text: "Cache", at: [0, 500] },
				{ id: "reads", from: "api", to: "db", text: "reads" },
				{ id: "fills", from: "api", to: "cache" },
			],
		});
		assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
		// The person bends "reads" up through a point of their own.
		await page.evaluate(() => {
			const { live, scene, find } = window.__canvas;
			const arrow = find("reads");
			const end = arrow.points.at(-1);
			const bent = { ...arrow, points: [[0, 0], [end[0] / 2, -160], end], version: arrow.version + 1, versionNonce: arrow.versionNonce + 1, updated: Date.now() };
			live.api.updateScene({ elements: scene().map((element) => (element.id === arrow.id ? bent : element)), captureUpdate: "IMMEDIATELY" });
		});
		const bent = await geometry(page, "reads");
		const moved = await command(board, { type: "canvas", change: [{ id: "db", move: [0, 240] }] });
		assert.equal(moved.status, 200, JSON.stringify(moved.data));
		const reads = await geometry(page, "reads");
		assert.equal(reads.points.length, 3, "the arrow is still bent");
		assert.deepEqual(reads.points[1], bent.points[1], "its bend where the person put it");
		assert.deepEqual(reads.points[0], bent.points[0], "its end at API, which stayed, where it was");
		assert.ok(onEdge(reads.points[2], await geometry(page, "db")), `its other end at Postgres where it went: ${reads.points[2]}`);
		const label = await page.evaluate(() => {
			const arrow = window.__canvas.find("reads");
			const text = window.__canvas.scene().find((element) => element.containerId === arrow.id && !element.isDeleted);
			return [Math.round(text.x + text.width / 2), Math.round(text.y + text.height / 2)];
		});
		assert.ok(Math.hypot(label[0] - reads.points[1][0], label[1] - reads.points[1][1]) < 2, `its words on its bend: ${label}`);

		// A frame round API and Postgres: "reads" goes in it, "fills" runs out of it to Cache.
		const framed = await command(board, { type: "canvas", add: [{ shape: "frame", id: "group", text: "Group", holds: ["api", "db"] }] });
		assert.equal(framed.status, 200, JSON.stringify(framed.data));
		const inFrame = await geometry(page, "reads");
		const group = await geometry(page, "group");
		assert.equal(inFrame.frameId, group.id);
		const shifted = await command(board, { type: "canvas", change: [{ id: "group", move: [120, 60] }] });
		assert.equal(shifted.status, 200, JSON.stringify(shifted.data));
		const carried = await geometry(page, "reads");
		assert.deepEqual(
			carried.points,
			inFrame.points.map(([x, y]) => [x + 120, y + 60]),
			"the arrow in the frame went with it, bend and all"
		);
		const fills = await geometry(page, "fills");
		assert.ok(onEdge(fills.points[0], await geometry(page, "api")), `the arrow out of the frame starts at API where it went: ${fills.points[0]}`);
		assert.ok(onEdge(fills.points.at(-1), await geometry(page, "cache")), `and still ends at Cache: ${fills.points.at(-1)}`);
	} finally {
		await context.close();
	}
});

test("things Claude puts in a frame go in rows inside it, in their order, and the frame grows to hold them", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("frames");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ shape: "frame", id: "team", text: "Team", size: [420, 240] }] })).status, 200);
		const names = ["one", "two", "three", "four", "five"];
		const added = await command(board, { type: "canvas", add: names.map((name) => ({ id: name, text: name.toUpperCase(), in: "team" })) });
		assert.equal(added.status, 200, JSON.stringify(added.data));
		assert.doesNotMatch(added.data.text, /Problems/);
		const team = await geometry(page, "team");
		const boxes = await Promise.all(names.map((name) => geometry(page, name)));
		assert.ok(team.height > 240, `the frame grew to hold them: ${team.width}×${team.height}`);
		for (const [index, box] of boxes.entries()) {
			assert.equal(box.frameId, team.id, `${names[index]} is in the frame`);
			assert.ok(box.x >= team.x && box.y >= team.y && box.x + box.width <= team.x + team.width && box.y + box.height <= team.y + team.height, `${names[index]} inside it: ${JSON.stringify(box)}`);
		}
		for (const [index, box] of boxes.entries()) {
			for (const other of boxes.slice(index + 1)) {
				const apart = box.x + box.width <= other.x || other.x + other.width <= box.x || box.y + box.height <= other.y || other.y + other.height <= box.y;
				assert.ok(apart, `${names[index]} and ${other.id} don't overlap`);
			}
		}
		const reading = [...boxes].sort((a, b) => (Math.abs(a.y - b.y) < 1 ? a.x - b.x : a.y - b.y)).map((box) => box.id);
		assert.deepEqual(reading, boxes.map((box) => box.id), "in rows, in the order given");

		// One put beside another in the frame goes where Claude said, and the frame grows round it.
		const beside = await command(board, { type: "canvas", add: [{ id: "six", text: "SIX", near: "five", side: "below", in: "team" }] });
		assert.equal(beside.status, 200, JSON.stringify(beside.data));
		const [five, six, roomier] = await Promise.all([geometry(page, "five"), geometry(page, "six"), geometry(page, "team")]);
		assert.ok(six.y >= five.y + five.height && Math.abs(six.x + six.width / 2 - (five.x + five.width / 2)) < 2, `six below five: ${JSON.stringify({ five, six })}`);
		assert.equal(six.frameId, roomier.id);
		assert.ok(six.y + six.height <= roomier.y + roomier.height, "the frame grew round it");

		// A box put in it by a change, from outside: it moves into the frame, and its arrow follows.
		const outside = await command(board, { type: "canvas", add: [{ id: "late", text: "Late", at: [team.x + team.width + 500, team.y] }, { id: "to-one", from: "late", to: "one" }] });
		assert.equal(outside.status, 200, JSON.stringify(outside.data));
		const changed = await command(board, { type: "canvas", change: [{ id: "late", in: "team" }] });
		assert.equal(changed.status, 200, JSON.stringify(changed.data));
		const grown = await geometry(page, "team");
		const late = await geometry(page, "late");
		assert.equal(late.frameId, grown.id);
		assert.ok(late.x >= grown.x && late.y >= grown.y && late.x + late.width <= grown.x + grown.width && late.y + late.height <= grown.y + grown.height, `Late inside the frame: ${JSON.stringify(late)} in ${JSON.stringify(grown)}`);
		assert.ok(onEdge((await geometry(page, "to-one")).points[0], late), "its arrow starts at it where it went");
		// Moved wholly out of the frame, which would hide it, it leaves the frame.
		const away = await command(board, { type: "canvas", change: [{ id: "late", move: [grown.width + 600, 0] }] });
		assert.match(away.data.text, /changed late "Late": moved \d+, 0, out of team/);
		assert.equal((await geometry(page, "late")).frameId, null);

		// In a frame the same change adds: the frame is made round them.
		const both = await command(board, { type: "canvas", add: [{ shape: "frame", id: "later", text: "Later" }, { id: "x1", text: "X1", in: "later" }, { id: "x2", text: "X2", in: "later" }] });
		assert.equal(both.status, 200, JSON.stringify(both.data));
		assert.doesNotMatch(both.data.text, /Problems/);
		const later = await geometry(page, "later");
		for (const name of ["x1", "x2"]) assert.equal((await geometry(page, name)).frameId, later.id, `${name} in the new frame`);
	} finally {
		await context.close();
	}
});

test("a name that's taken is said so, with the id the new thing got; a name only words match is free; answers name new things by their ids", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("names");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API" }, { text: "Redis" }] })).status, 200);
		const clash = await command(board, { type: "canvas", add: [{ id: "api", text: "Another API" }] });
		assert.equal(clash.status, 200, JSON.stringify(clash.data));
		const fresh = (await aliveOn(page)).find((element) => element.type === "rectangle" && element.ref !== "api" && element.ref !== "r1");
		assert.match(fresh?.ref ?? "", /^r\d+$/, "the new box has an id of its own");
		assert.match(clash.data.text, new RegExp(`Problems: "api" is taken by api "API": the new box is ${fresh.ref}`));
		assert.equal(await page.evaluate(() => window.__canvas.find("api") && window.__canvas.scene().find((element) => element.containerId === window.__canvas.find("api").id)?.text), "API", "api is still the first box");

		const free = await command(board, { type: "canvas", add: [{ id: "redis", text: "Cache" }] });
		assert.doesNotMatch(free.data.text, /Problems/, "a box saying Redis doesn't take the name redis");
		assert.match(free.data.text, /Ids: redis "Cache"/);

		const joined = await command(board, { type: "canvas", add: [{ text: "Left" }, { text: "Right" }, { from: "Left", to: "Right", text: "goes" }, { shape: "frame", text: "Pair", holds: ["Left", "Right"] }] });
		assert.equal(joined.status, 200, JSON.stringify(joined.data));
		assert.match(joined.data.text, /joined r\d+ "Left" → r\d+ "Right" "goes"/);
		assert.match(joined.data.text, /framed r\d+ "Left", r\d+ "Right" as "Pair"/);
		assert.doesNotMatch(joined.data.text, /\bink[a-z0-9]{4,}/, "no element ids in the answer");

		const odd = await command(board, { type: "canvas", add: [{ id: "Auth Service", text: "Auth" }] });
		assert.match(odd.data.text, /Problems: "Auth Service" can't be an id[^:]*: the new box is r\d+/);
	} finally {
		await context.close();
	}
});

/** The page's line while the canvas isn't open. */
const openingLine = (page) => page.locator(".loading p").textContent();

test("a canvas the hub can't read says so in the hub's words, and opens on Try again once the file's fixed", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("unreadable");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const good = readFileSync(board.file, "utf8");
		writeFileSync(board.file, "{ half a canvas");
		const page = await context.newPage();
		await page.goto(board.open);
		const again = page.locator(".loading button", { hasText: "Try again" });
		await again.waitFor();
		assert.equal(await openingLine(page), `Couldn't open the canvas: Couldn't read ${board.file}.`);
		assert.equal(await again.evaluate((button) => document.activeElement === button), true, "Try again has the focus");
		writeFileSync(board.file, good);
		await again.click();
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		assert.equal(await page.locator(".loading").count(), 0, "the canvas is open");
	} finally {
		await context.close();
	}
});

test("a canvas that can't reach the hub waits, says so, and opens by itself once the hub answers", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("waiting");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await context.newPage();
		// The hub goes away just as the page asks for its canvas.
		const asked = `**/api/canvas/${board.id}`;
		await page.route(asked, (route) => route.abort("connectionrefused"));
		await page.goto(board.open);
		await until(async () => /Can't reach the ContextPen hub/.test(await openingLine(page)), "the page to say it waits for the hub");
		assert.equal(await page.locator(".loading button").count(), 0, "nothing to press: it opens by itself");
		await page.unroute(asked);
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });

		// The canvas's own code doesn't come as the hub goes away: the page says so instead of "Opening…", and
		// loads again once the hub answers.
		const second = await context.newPage();
		const code = "**/vendor/excalidraw/excalidraw.js";
		const hub = "**/favicon.svg";
		await second.route(code, (route) => route.abort("connectionrefused"));
		await second.route(hub, (route) => route.abort("connectionrefused"));
		await second.goto(board.open);
		await until(async () => /Can't reach the ContextPen hub/.test(await second.locator(".loading").textContent()), "the page to say the hub is away");
		await second.unroute(code);
		await second.unroute(hub);
		await second.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });

		// With the hub there and the code still missing, the page says so once, and doesn't reload over and over.
		const third = await context.newPage();
		await third.route(code, (route) => route.abort("connectionrefused"));
		let loads = 0;
		third.on("load", () => (loads += 1));
		await third.goto(board.open);
		await until(async () => /The canvas's code didn't load\. Reload the page to try again\./.test(await third.locator(".loading").textContent()), "the page to say its code didn't load");
		await third.waitForTimeout(2500);
		assert.equal(loads, 1, "no reloads of its own");
	} finally {
		await context.close();
	}
});

test("a Send's wait for Claude speaks for that Send only: an earlier one's doesn't end a later one", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("sends");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await context.newPage();
		// The page's clock, moved on by the test: a Send waits 20 seconds for Claude to take it.
		await page.clock.install();
		await page.goto(board.open);
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		const sending = () => page.evaluate(() => window.__canvas.live.sending);
		const send = async (note) => {
			// A Claude session listens for the project.
			await call("/api/inbox", { cwd: board.cwd, session: "canvas-test" });
			await page.locator(".contextpen-send").click();
			await page.locator(".contextpen-pop textarea").fill(note);
			const answered = page.waitForResponse((response) => response.url().endsWith(`/api/canvas/${board.id}/send`));
			await page.locator(".contextpen-pop .go").click();
			assert.equal((await (await answered).json()).ok, true, "the hub has a session to give it to");
		};
		await send("first");
		// Claude takes it.
		assert.equal((await call("/api/marks/take", { board: board.id })).status, 200);
		await until(async () => (await sending()) === false, "the first Send taken");
		await page.clock.fastForward(10_000);
		await send("second");
		assert.equal(await sending(), true);
		// The first Send's 20 seconds are up; the second's aren't.
		await page.clock.fastForward(11_000);
		await page.waitForTimeout(200);
		assert.equal(await sending(), true, "the second Send still waits for Claude");
		assert.equal(await page.locator(".contextpen-send").getAttribute("aria-label"), "Sending to Claude");
		assert.doesNotMatch((await page.locator(".contextpen-toast").textContent()) ?? "", /hasn't taken it yet/);
		// The second's own 20 seconds are up, and it isn't taken: that's said.
		await page.clock.fastForward(10_000);
		await page.locator(".contextpen-toast.on", { hasText: "Claude hasn't taken it yet" }).waitFor();
		assert.equal(await sending(), false);
	} finally {
		await context.close();
	}
});

/** How far a point is from a shape's outline: a diamond's four sides, an ellipse's curve (near enough), else its box's. */
const offOutline = ([x, y], shape) => {
	if (shape.type === "ellipse") {
		const [a, b] = [shape.width / 2, shape.height / 2];
		const [dx, dy] = [x - (shape.x + a), y - (shape.y + b)];
		const scale = 1 / Math.hypot(dx / a, dy / b);
		return Math.hypot(dx, dy) * Math.abs(1 - scale);
	}
	const toSegment = (a, b) => {
		const length = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
		const along = length ? Math.max(0, Math.min(1, ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / length)) : 0;
		return Math.hypot(x - (a.x + along * (b.x - a.x)), y - (a.y + along * (b.y - a.y)));
	};
	const { x: left, y: top, width, height } = shape;
	const corners =
		shape.type === "diamond"
			? [
					{ x: left + width / 2, y: top },
					{ x: left + width, y: top + height / 2 },
					{ x: left + width / 2, y: top + height },
					{ x: left, y: top + height / 2 },
				]
			: [
					{ x: left, y: top },
					{ x: left + width, y: top },
					{ x: left + width, y: top + height },
					{ x: left, y: top + height },
				];
	return Math.min(...corners.map((corner, index) => toSegment(corner, corners[(index + 1) % 4])));
};

test("a Mermaid draft has room for its words: no word in a diamond or a circle is broken, what's beside one moves over, and its arrows still reach", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("diamonds");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		const drawn = await command(board, {
			type: "canvas",
			mermaid: "flowchart LR\n  S((Start)) --> A[New lead]\n  A --> B{Qualified?}\n  B -->|yes| C[Book a call]\n  B -->|no| D[Nurture]\n  C --> E{Authenticated?}\n  E --> F(((Finished)))",
		});
		assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
		assert.match(drawn.data.text, /o\d+ "Start"/);
		assert.match(drawn.data.text, /d\d+ "Qualified\?"/);
		assert.match(drawn.data.text, /d\d+ "Authenticated\?"/);
		const elements = await page.evaluate(() =>
			window.__canvas
				.scene()
				.filter((element) => !element.isDeleted)
				.map(({ id, type, x, y, width, height, text, originalText, containerId, points, startBinding, endBinding }) => ({
					id,
					type,
					x,
					y,
					width,
					height,
					text,
					originalText,
					containerId,
					points: points?.map(([px, py]) => [x + px, y + py]),
					from: startBinding?.elementId,
					to: endBinding?.elementId,
				}))
		);
		const byId = new Map(elements.map((element) => [element.id, element]));
		const shapes = elements.filter((element) => ["rectangle", "diamond", "ellipse"].includes(element.type));
		assert.equal(shapes.filter((element) => element.type === "diamond").length, 2);
		for (const shape of shapes) {
			const label = elements.find((element) => element.containerId === shape.id);
			assert.equal(label.text.replace(/\s+/g, " "), label.originalText.replace(/\s+/g, " "), `"${label.originalText}" written whole: ${JSON.stringify(label.text)}`);
		}
		// The two rings of "Finished" are one thing: the outer one keeps round the inner.
		const [inner, outer] = shapes.filter((element) => element.type === "ellipse" && elements.find((label) => label.containerId === element.id)?.originalText === "Finished").sort((a, b) => a.width - b.width);
		assert.ok(outer.x < inner.x && outer.x + outer.width > inner.x + inner.width, `the outer ring is round the inner: ${JSON.stringify({ inner, outer })}`);
		const apartFrom = shapes.filter((element) => element !== inner);
		for (const [index, one] of apartFrom.entries()) {
			for (const other of apartFrom.slice(index + 1)) {
				const apart = one.x + one.width + 20 <= other.x || other.x + other.width + 20 <= one.x || one.y + one.height + 20 <= other.y || other.y + other.height + 20 <= one.y;
				assert.ok(apart, `${one.type} at ${Math.round(one.x)} and ${other.type} at ${Math.round(other.x)} keep apart`);
			}
		}
		for (const arrow of elements.filter((element) => element.type === "arrow")) {
			assert.ok(offOutline(arrow.points[0], byId.get(arrow.from)) < 8, `an arrow starts at ${byId.get(arrow.from).type}'s edge: ${arrow.points[0]}`);
			assert.ok(offOutline(arrow.points.at(-1), byId.get(arrow.to)) < 8, `an arrow ends at ${byId.get(arrow.to).type}'s edge: ${arrow.points.at(-1)}`);
		}

		// A subgraph round a diamond grows with it, so what it held it still holds; the arrows' ends go along.
		const stretched = await page.evaluate(() =>
			window.__canvas.roomForWords([
				{ id: "group", type: "rectangle", x: 0, y: 0, width: 420, height: 200, label: { text: "Sign-up", fontSize: 18, verticalAlign: "top" } },
				{ id: "ask", type: "diamond", x: 120, y: 50, width: 100, height: 100, label: { text: "Authenticated?", fontSize: 18 } },
				{ id: "yes", type: "rectangle", x: 280, y: 70, width: 110, height: 60, label: { text: "Yes", fontSize: 18 } },
				{ id: "out", type: "rectangle", x: 480, y: 70, width: 110, height: 60, label: { text: "Out", fontSize: 18 } },
				{ id: "a", type: "arrow", x: 220, y: 100, points: [[0, 0], [30, 0], [60, 0]], start: { id: "ask" }, end: { id: "yes" } },
				{ id: "b", type: "arrow", x: 390, y: 100, points: [[0, 0], [90, 0]], start: { id: "yes" }, end: { id: "out" } },
			])
		);
		const [group, ask, yes, out, a, b] = stretched;
		const growth = ask.width - 100;
		assert.ok(growth > 40, `the diamond grew: ${ask.width}`);
		assert.equal(ask.x + ask.width / 2, 170, "round its middle");
		assert.deepEqual([group.x, group.width], [-growth / 2, 420 + growth], "the subgraph grew by as much");
		for (const box of [ask, yes]) assert.ok(box.x >= group.x && box.x + box.width <= group.x + group.width, `${box.id} is still in the subgraph`);
		assert.deepEqual([yes.x, yes.width, out.x], [280 + growth / 2, 110, 480 + growth / 2], "what's right of it moved over, as it was");
		assert.deepEqual([a.x, a.x + a.points.at(-1)[0]], [ask.x + ask.width, yes.x], "the arrow still runs from the diamond's tip to Yes");
		assert.deepEqual([b.x, b.x + b.points.at(-1)[0]], [yes.x + yes.width, out.x], "and on to Out");
	} finally {
		await context.close();
	}
});

test("Claude's answers say a thing's words as they were written, not as Excalidraw wrapped them", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("wrapped");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		const added = await command(board, { type: "canvas", add: [{ id: "q", text: "Qualified?", at: [100, 100] }, { id: "title", shape: "text", text: "Onboarding list", at: [100, 300] }] });
		assert.equal(added.status, 200, JSON.stringify(added.data));
		// The person narrows the box and the text: Excalidraw wraps their words to fit, mid-word.
		await page.evaluate(() => {
			const { live, scene, find } = window.__canvas;
			const box = find("q").id;
			const title = find("title").id;
			const narrowed = (element, more) => ({ ...element, ...more, version: element.version + 1, versionNonce: element.versionNonce + 1, updated: Date.now() });
			const next = scene().map((element) => {
				if (element.id === box) return narrowed(element, { width: 70 });
				if (element.containerId === box) return narrowed(element, { text: "Qualifi\ned?" });
				if (element.id === title) return narrowed(element, { text: "Onboardi\nng list", autoResize: false, width: 80 });
				return element;
			});
			live.api.updateScene({ elements: next, captureUpdate: "IMMEDIATELY" });
		});
		const changed = await command(board, { type: "canvas", change: [{ id: "q", color: "blue" }] });
		assert.match(changed.data.text, /changed q "Qualified\?": now blue/);
		const inked = await command(board, { type: "draw", kind: "underline", target: "Onboarding list" });
		assert.equal(inked.status, 200, JSON.stringify(inked.data));
		assert.equal(inked.data.drew, 'underlined title "Onboarding list"', "found by its words, and said as written");
	} finally {
		await context.close();
	}
});

test("a Restore offer waits for its answer: a toast over it, a save and another reload don't lose what it offers", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("restore-waits");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		page.on("dialog", (dialog) => dialog.accept());
		await atOrigin(page);
		const saves = `**/api/canvas/${board.id}`;
		await page.route(saves, (route) =>
			route.request().method() === "PUT" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Couldn't write the file." }) }) : route.continue()
		);
		await drawBox(page, 300, 300, 200, 120);
		await page.locator(".contextpen-toast.on", { hasText: "Couldn't save the canvas" }).waitFor();
		await page.reload();
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		await page.unroute(saves);
		const offer = page.locator(".contextpen-toast.on", { hasText: "This tab had changes that weren't saved" });
		await offer.waitFor();
		assert.equal(await offer.locator("button", { hasText: "Discard" }).count(), 1, "it can be let go, too");
		// Claude adds a box meanwhile: its toast goes over the offer, and the canvas saves, without the person's box.
		assert.equal((await command(board, { type: "canvas", add: [{ id: "cache", text: "Cache", at: [800, 100] }] })).status, 200);
		await page.locator(".contextpen-toast.on", { hasText: "Claude added box" }).waitFor();
		const claudes = (elements) => elements.some((element) => (element.ref ?? element.customData?.contextpen?.ref) === "cache");
		const theirs = (elements) => elements.filter((element) => element.type === "rectangle" && (element.ref ?? element.customData?.contextpen?.ref) !== "cache");
		await until(async () => claudes(fileOf(board).elements), "Claude's box saved");
		await offer.waitFor({ timeout: 8_000 });
		// Reloaded with no answer given, the tab still has it to offer.
		await page.reload();
		await page.waitForFunction(() => window.__canvas?.live.api && window.__canvas.live.connected, null, { timeout: 20_000 });
		const restore = page.locator(".contextpen-toast.on button", { hasText: "Restore" });
		await restore.waitFor();
		await restore.click();
		await until(async () => theirs(await aliveOn(page)).length === 1, "the person's box back on the canvas");
		await until(async () => theirs(fileOf(board).elements).length === 1 && claudes(fileOf(board).elements), "both boxes in the file");
		assert.equal(await page.locator(".contextpen-toast.on", { hasText: "This tab had changes" }).count(), 0, "answered, the offer goes");
		await until(() => focused(page, ".excalidraw-container"), "the canvas's keys back after Restore");
	} finally {
		await context.close();
	}
});

test("a Send handed to Claude and given back, as a turn that didn't take it gives it, says so at once", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("given-back");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		// A Claude session listens for the project.
		await call("/api/inbox", { cwd: board.cwd, session: "canvas-test" });
		await page.locator(".contextpen-send").click();
		await page.locator(".contextpen-pop textarea").fill("look at this");
		const answered = page.waitForResponse((response) => response.url().endsWith(`/api/canvas/${board.id}/send`));
		await page.locator(".contextpen-pop .go").click();
		assert.equal((await (await answered).json()).ok, true);
		assert.equal(await page.evaluate(() => window.__canvas.live.sending), true);
		// A prompt hook takes it, then gives it back.
		const taken = await call("/api/marks/take", { board: board.id, willAck: true });
		assert.ok(taken.data.lease, JSON.stringify(taken.data));
		assert.equal((await call("/api/marks/release", { lease: taken.data.lease })).status, 200);
		await page.locator(".contextpen-toast.on", { hasText: "Claude didn't get it after all" }).waitFor({ timeout: 5_000 });
		assert.equal(await page.evaluate(() => window.__canvas.live.sending), false);
		assert.equal(await page.locator(".contextpen-send").getAttribute("aria-label"), "Send to Claude");
	} finally {
		await context.close();
	}
});

test("a frame Claude makes holds things as the change leaves them: not one it removed, nor another frame", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("holds");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		const drawn = await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [0, 0] }, { id: "db", text: "Postgres", at: [300, 0] }, { shape: "frame", id: "old", text: "Old", holds: ["db"] }] });
		assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
		const db = await geometry(page, "db");
		const framed = await command(board, { type: "canvas", remove: ["api"], add: [{ shape: "frame", id: "group", text: "Group", holds: ["api", "db", "old"] }] });
		assert.equal(framed.status, 200, JSON.stringify(framed.data));
		assert.match(framed.data.text, /framed db "Postgres" as "Group"/);
		assert.match(framed.data.text, /Problems: no api to frame; old is a frame itself, and frames don't go in frames/);
		const group = await geometry(page, "group");
		assert.equal((await geometry(page, "db")).frameId, group.id);
		assert.equal((await geometry(page, "old")).frameId ?? null, null, "a frame isn't put in a frame");
		assert.ok(group.x > db.x - 60 && group.x + group.width < db.x + db.width + 60, `round Postgres, not round the box that went: ${JSON.stringify({ group, db })}`);
	} finally {
		await context.close();
	}
});

test("a tab off the hub's line while its file changed takes the change in before it saves its own", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("caught-up");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		assert.equal((await command(board, { type: "canvas", add: [{ id: "api", text: "API", at: [80, 120] }] })).status, 200);
		await until(async () => fileOf(board).elements.some((element) => element.customData?.contextpen?.ref === "api"), "Claude's box in the file");
		await atOrigin(page);
		await stopHub();
		await page.waitForFunction(() => !window.__canvas.live.connected, null, { timeout: 15_000 });
		// While the hub's away the file changes on disk (git, an editor), which no page hears of, and the person draws.
		const file = fileOf(board);
		const api = file.elements.find((element) => element.customData?.contextpen?.ref === "api");
		file.elements.push({ ...api, id: "from-git", x: 900, y: 500, boundElements: null, customData: { contextpen: { ref: "r40" } }, version: 1, versionNonce: 5 });
		writeFileSync(board.file, JSON.stringify(file, null, "\t"));
		await drawBox(page, 300, 400, 200, 120);
		await startHub();
		await until(async () => {
			const elements = fileOf(board).elements;
			return elements.some((element) => element.id === "from-git") && elements.filter((element) => element.type === "rectangle").length === 3;
		}, "the file's own new box, Claude's and the person's all in the file", 20_000);
		assert.ok((await aliveOn(page)).some((element) => element.id === "from-git"), "and on the canvas");
	} finally {
		await context.close();
		await hubBack();
	}
});

/** A one-pixel PNG: a picture's data, as the file keeps it. */
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/** A picture as the person drops one in: its data among the canvas's files, and an image that uses it. */
const addPicture = (page, id, fileId, x, y) =>
	page.evaluate(
		([id, fileId, x, y, dataURL]) => {
			const { live, scene } = window.__canvas;
			live.api.addFiles([{ id: fileId, dataURL, mimeType: "image/png", created: Date.now() }]);
			const image = {
				...{ id, type: "image", x, y, width: 160, height: 120, angle: 0, strokeColor: "transparent", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid" },
				...{ roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 7, version: 1, versionNonce: 11, isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false },
				...{ fileId, status: "saved", scale: [1, 1], crop: null },
			};
			live.api.updateScene({ elements: [...scene(), image], captureUpdate: "IMMEDIATELY" });
		},
		[id, fileId, x, y, PIXEL]
	);
/** A picture in a canvas's file, live, and whether the file has its data too. */
const pictureIn = (board, id) => fileOf(board).elements.find((element) => element.id === id && !element.isDeleted);
const dataIn = (board, fileId) => fileOf(board).files?.[fileId]?.dataURL === PIXEL;

test("a picture deleted and brought back with Undo is in the file with its data again", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("picture-undo");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		await atOrigin(page);
		await addPicture(page, "photo", "pic-1", 400, 300);
		await until(async () => pictureIn(board, "photo") && dataIn(board, "pic-1"), "the picture and its data in the file");
		// The person selects the picture and deletes it: the file keeps neither it nor its data.
		await page.locator('[data-testid="toolbar-selection"]').click({ force: true });
		await page.mouse.click(480, 360);
		await page.keyboard.press("Delete");
		await until(async () => !pictureIn(board, "photo") && !fileOf(board).files?.["pic-1"], "the picture and its data gone from the file");
		// Undo brings it back, and its data comes to the file again with it.
		await page.keyboard.press("ControlOrMeta+z");
		await until(async () => (await aliveOn(page)).some((element) => element.id === "photo"), "the picture back on the canvas");
		await until(async () => pictureIn(board, "photo") && dataIn(board, "pic-1"), "the picture back in the file with its data");
		// And it stays through the saves after it.
		await drawBox(page, 700, 500, 120, 80);
		await until(async () => fileOf(board).elements.some((element) => element.type === "rectangle"), "the box drawn after it in the file");
		assert.ok(pictureIn(board, "photo") && dataIn(board, "pic-1"), "the picture's data is still in the file");
	} finally {
		await context.close();
	}
});

test("two tabs: a picture one tab deleted and the other puts back is in the file with its data", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("picture-tabs");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const first = await openPage(context, board);
		const second = await openPage(context, board);
		await addPicture(first, "photo", "pic-1", 400, 300);
		await until(async () => pictureIn(board, "photo") && dataIn(board, "pic-1"), "the picture and its data in the file");
		await until(async () => (await aliveOn(second)).some((element) => element.id === "photo"), "the picture in the second tab");
		// The second tab deletes it: the file drops its data, which the first tab sent and holds as saved.
		await second.evaluate(() => {
			const { live, scene } = window.__canvas;
			const gone = scene().map((element) => (element.id === "photo" ? { ...element, isDeleted: true, version: element.version + 1, versionNonce: element.versionNonce + 1, updated: Date.now() } : element));
			live.api.updateScene({ elements: gone, captureUpdate: "IMMEDIATELY" });
		});
		await until(async () => !pictureIn(board, "photo") && !fileOf(board).files?.["pic-1"], "the picture and its data gone from the file");
		await until(async () => !(await aliveOn(first)).some((element) => element.id === "photo"), "the picture gone from the first tab");
		// The first tab pastes the picture in again: the same data, which the file no longer has.
		await addPicture(first, "photo-again", "pic-1", 600, 300);
		await until(async () => pictureIn(board, "photo-again") && dataIn(board, "pic-1"), "the pasted picture in the file with its data");
	} finally {
		await context.close();
	}
});

test("a picture's data the file lost behind the tab's back goes to the file again with the tab's next save", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const board = await newCanvas("picture-lost");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const page = await openPage(context, board);
		await addPicture(page, "photo", "pic-1", 400, 300);
		await until(async () => pictureIn(board, "photo") && dataIn(board, "pic-1"), "the picture and its data in the file");
		// The file loses the picture's data on disk, its element still there (a merge gone wrong, say), as the person
		// moves the picture: whichever the tab hears of first, the data is back in the file with the move.
		const file = fileOf(board);
		file.files = {};
		writeFileSync(board.file, JSON.stringify(file, null, "\t"));
		await page.evaluate(() => {
			const { live, scene } = window.__canvas;
			const moved = scene().map((element) => (element.id === "photo" ? { ...element, x: element.x + 40, version: element.version + 1, versionNonce: element.versionNonce + 1, updated: Date.now() } : element));
			live.api.updateScene({ elements: moved, captureUpdate: "IMMEDIATELY" });
		});
		await until(async () => pictureIn(board, "photo")?.x === 440 && dataIn(board, "pic-1"), "the moved picture in the file with its data");
	} finally {
		await context.close();
	}
});

test("the canvas page reaches the hub and Excalidraw's library site and nowhere else: no request, and no font, from another place", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// Another place on this machine, standing in for any site or CDN: it counts what reaches it.
	const { createServer } = await import("node:http");
	let reached = 0;
	const elsewhere = createServer((_req, res) => {
		reached += 1;
		res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/plain" });
		res.end("ok");
	});
	elsewhere.listen(0, "127.0.0.1");
	await once(elsewhere, "listening");
	const other = `http://127.0.0.1:${elsewhere.address().port}`;
	const board = await newCanvas("reach");
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	try {
		const policy = (await fetch(board.open)).headers.get("content-security-policy");
		assert.equal(
			policy,
			`frame-ancestors 'none'; connect-src 'self' ws://127.0.0.1:${PORT} https://libraries.excalidraw.com https://us-central1-excalidraw-room-persistence.cloudfunctions.net data: blob:; font-src 'self' data: blob:`
		);
		// The page opens and gets on the hub's line under that policy.
		const page = await openPage(context, board);
		const tried = await page.evaluate(async (other) => {
			const blockedOr = (promise, done) => promise.then(done, () => "blocked");
			return {
				request: await blockedOr(fetch(`${other}/api`), () => "reached"),
				font: await blockedOr(new FontFace("Elsewhere", `url(${other}/font.woff2)`).load(), () => "loaded"),
				hub: await blockedOr(fetch("/favicon.svg"), (response) => response.ok),
				data: await blockedOr(fetch("data:text/plain,hi"), (response) => response.text()),
			};
		}, other);
		assert.deepEqual(tried, { request: "blocked", font: "blocked", hub: true, data: "hi" });
		assert.equal(reached, 0, "nothing reached the other place");
		// And it's still a canvas: Claude's change lands on it.
		assert.equal((await command(board, { type: "canvas", add: [{ id: "note", text: "Local", at: [80, 120] }] })).status, 200);
		await until(async () => (await aliveOn(page)).some((element) => element.text === "Local"), "Claude's note on the canvas");
	} finally {
		await context.close();
		elsewhere.close();
		elsewhere.closeAllConnections();
	}
});
