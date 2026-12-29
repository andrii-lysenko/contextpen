/**
 * What a page does while the hub is away isn't lost: a note changed, a mark erased and a mark taken back with ⌘Z then
 * reach the hub when it's back, rather than the hub's older copies putting them back. Drives a real Chrome; skips
 * without one.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const PORT = 45_000 + Math.floor(Math.random() * 900);
const HUB = `http://127.0.0.1:${PORT}`;
const HOME = mkdtempSync(join(tmpdir(), "contextpen-offline-"));
mkdirSync(join(HOME, "user"), { recursive: true });

let chromium = null;
try {
	({ chromium } = await import("playwright-core"));
} catch {
	// Not installed: the test skips.
}

const until = async (check, what, ms = 15_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await new Promise((done) => setTimeout(done, 150));
	}
	assert.fail(`Timed out waiting for ${what}`);
};

let hub = null;
const startHub = async () => {
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(PORT), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: join(HOME, "data"), HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${HUB}/api/health`)).ok, "the hub to start");
};
const stopHub = async () => {
	if (!hub || hub.exitCode !== null || hub.signalCode !== null) return;
	const exited = once(hub, "exit");
	hub.kill();
	await exited;
};
const marksOf = async (board) => (await (await fetch(`${HUB}/api/marks?board=${board}&status=all&author=all`)).json()).marks;

after(async () => {
	await stopHub();
	rmSync(HOME, { recursive: true, force: true });
});

test("a note changed, a mark erased and a mark undone while the hub was away reach it when it's back", { timeout: 90_000 }, async (t) => {
	if (!chromium) return t.skip("playwright-core isn't installed (npm install --prefix test)");
	let browser;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	} catch (error) {
		return t.skip(`no Chrome to run (${String(error.message).split("\n")[0]})`);
	}
	try {
		await startHub();
		const board = await (
			await fetch(`${HUB}/api/boards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: "demo", cwd: join(HOME, "project") }) })
		).json();
		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		await page.goto(board.open);
		await page.waitForFunction(() => window.__contextpen?.state.connected);
		// Three marks, from the page as the person would make them, in the hub.
		const ids = await page.evaluate(async () => {
			const kit = window.__contextpen;
			const one = await kit.addMark({ kind: "box", reading: "boxed the logo", note: "first thoughts", ink: { kind: "box", target: { quote: "Rhythmery Dance Studio" } } }, { edit: false });
			const two = await kit.addMark({ kind: "box", reading: "boxed the price", ink: { kind: "box", target: { quote: "Book a free trial" } } }, { edit: false });
			const three = await kit.addMark({ kind: "box", reading: "boxed the heading", ink: { kind: "box", target: { quote: "Rhythmery Dance Studio" } } }, { edit: false });
			return [one.id, two.id, three.id];
		});
		await until(async () => (await marksOf(board.id)).length === 3, "the marks in the hub");

		// The hub goes away. On the page: the newest mark taken back with ⌘Z, a note changed, a mark erased.
		await stopHub();
		await page.waitForFunction(() => !window.__contextpen.state.connected, null, { timeout: 15_000 });
		await page.evaluate(() => window.__contextpen.undo());
		await page.waitForFunction((three) => !window.__contextpen.state.marks.has(three), ids[2]);
		await page.evaluate(([one, two]) => {
			const kit = window.__contextpen;
			kit.editNote(one);
			return two;
		}, ids);
		// The note box takes the keyboard a frame after it opens.
		await page.locator(".ink-text.editing:focus").waitFor();
		for (let index = 0; index < "first thoughts".length; index += 1) await page.keyboard.press("Backspace");
		await page.keyboard.type("second thoughts");
		await page.keyboard.press("Enter");
		await page.evaluate((two) => window.__contextpen.removeMark(two), ids[1]);
		await page.waitForTimeout(500);

		// Back: the hub has the page's word on all three, and the page keeps it. The mark taken back doesn't wait to go
		// to Claude.
		await startHub();
		await page.waitForFunction(() => window.__contextpen.state.connected, null, { timeout: 20_000 });
		await until(async () => {
			const marks = await marksOf(board.id);
			return marks.length === 1 && marks[0].note === "second thoughts";
		}, "the hub to have the changed note, and not the erased mark nor the one taken back");
		assert.equal(await page.evaluate((one) => window.__contextpen.state.marks.get(one)?.mark.note, ids[0]), "second thoughts");
		assert.equal(await page.evaluate((two) => window.__contextpen.state.marks.has(two), ids[1]), false);
		assert.equal(await page.evaluate((three) => window.__contextpen.state.marks.has(three), ids[2]), false);
	} finally {
		await browser.close();
	}
});
