/**
 * What the kit tells Claude about a page, in a real browser: fields named by their labels and never by what's typed
 * in them, hidden words left out, quotes found where they show, selectors that name one element, a mark's number
 * drawn round what the mark marked, words read before a canvas behind them, Claude's ink scrolled into view, marks on
 * a closed menu kept in place, failed draws that leave nothing, and Claude's change to a page waiting for the
 * person's work. And what the page says back: a tool's letter after a stroke picking the tool, notes ⌘Z takes back
 * and that keep their lines, resolved marks cleared in one go, marks the hub won't keep, a board it forgot, a board in
 * no project, and a hub that's away or says no. Recordings: Record again as the one under review was, films let go
 * once they're done with, Claude's sheets kept to what the hub takes, and a recording that couldn't be sent said so to
 * Claude at once. And the rest of what the page says: the history cleared only when asked twice and done, Claude's
 * lines one over another, a note that couldn't be spoken, and the dock at any width, its tools staying put as Send
 * comes and goes. Where things sit: a held hover's pill above the dock, a mark's words in the window, the note box
 * saying what a mark reads as and keeping off it, and notes kept off one another. And the rest: the marks list
 * offering only what applies, the drop overlay only where a drop opens the file, and marks keeping up with a page that
 * keeps growing. What marks say and where ink sits: an arrow that stops short of a button pointing at the button, part
 * of a picture said as which part, and ink kept to the box its target scrolls in. And the keys: those a page keeps for
 * itself, its own listed on the keys card, and Esc closing a recording's review. And the last of it: a miss offering
 * only what shares its words, the outline saying what it leaves out, a stroke kept to the pointer that began it, an
 * eraser stroke called off putting back what it faded, a canvas's picture never a blank box and one budget for a
 * stroke's points, a canvas under a review's film still read as itself, a hold with no hover style saying so, a
 * notice's way through, and marks the hub gives back waiting again. And where marks sit as the page changes under
 * them: never making it wider, so a phone keeps its dock on the screen, ink fitted to an anchor that narrowed, what
 * scrolls under a sticky header going under it, and a viewer's notes kept to its stage; Copy as Markdown naming a live
 * board's dev server, and a canvas's change sent to a page saying where those go. And a page that has ways of its
 * own: a key left to what the person is using there (a field in a closed shadow root, a grid), the layer put back when
 * the page clears its document of what it didn't render, and a site that changes its page without loading it, where a
 * mark stays with the page it was made on. Runs Chrome headless through playwright-core; skipped where there's no
 * Chrome.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { traceText } from "../plugin/web/recording-words.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const PORT = 47_100 + Math.floor(Math.random() * 800);
const HUB = `http://127.0.0.1:${PORT}`;
const HOME = mkdtempSync(join(tmpdir(), "contextpen-kit-"));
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

/**
 * A page of the test's own in a folder of the project, opened on a board of its own. A `script` runs in it before
 * anything of the page's or the kit's; `hasTouch` gives it a touch screen as well as the mouse.
 */
const openPage = async (name, html, viewport = { width: 1200, height: 800 }, { script = null, hasTouch = false } = {}) => {
	const folder = join(CWD, name);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), html);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport, hasTouch });
	if (script) await page.addInitScript(script);
	await page.goto(board.open);
	await page.locator(".dock").waitFor();
	await connected(board.id);
	return { page, board };
};

const marksText = (board) => call(`/api/marks?board=${board.id}&format=text`).then(({ data }) => data);

/** Boxes an element, as the person would with the box tool: a little outside its edges. */
const boxElement = (page, selector) =>
	page.evaluate((selector) => {
		const rect = document.querySelector(selector).getBoundingClientRect();
		const points = [
			{ x: rect.left + scrollX - 6, y: rect.top + scrollY - 6 },
			{ x: rect.right + scrollX + 6, y: rect.bottom + scrollY + 6 },
		];
		const mark = window.__contextpen.stroke(points, "box");
		return mark && { id: mark.id, n: mark.n, reading: mark.reading, context: mark.context, targets: mark.targets, anchor: mark.stroke.anchor };
	}, selector);

const startHub = async () => {
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(PORT), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: join(HOME, "data"), HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${HUB}/api/health`).catch(() => null))?.ok, "the hub to start");
};
const stopHub = async () => {
	if (!hub || hub.exitCode !== null || hub.signalCode !== null) return;
	const exited = once(hub, "exit");
	hub.kill();
	await exited;
};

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

const SECRETS = ["hunter2-secret", "4242424242424242", "918273", "me@example.org", "remember-the-milk"];

test("a form's fields are named by their labels and their state, never by what's typed in them", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"login",
		`<!doctype html><title>Sign in</title><body style="font:16px system-ui;padding:40px">
		<form style="display:grid;gap:14px;width:360px">
			<label for="email">Email</label><input id="email" type="email">
			<label>Password <input id="password" type="password" name="pw"></label>
			<label for="card">Card number</label><input id="card" autocomplete="cc-number" name="number">
			<input id="code" autocomplete="one-time-code" aria-label="Verification code">
			<label><input type="checkbox" id="remember" checked> Remember me</label>
			<span id="plan-label">Plan</span>
			<select id="plan" aria-labelledby="plan-label"><option>Monthly</option><option selected>Yearly</option></select>
			<select id="expiry" autocomplete="cc-exp-month" aria-label="Expiry month"><option>01</option><option selected>07</option></select>
			<div role="tablist"><button type="button" id="login-tab" role="tab" aria-selected="true">Log in</button><button type="button" role="tab" aria-selected="false">Sign up</button></div>
			<button type="button" id="dark" role="switch" aria-checked="false">Dark mode</button>
			<button type="button" id="bold" aria-pressed="true">Bold</button>
			<textarea id="notes" placeholder="Anything else?"></textarea>
			<input id="search" type="search" placeholder="Search the help">
			<input id="go" type="submit" value="Sign in">
		</form></body>`
	);
	await page.locator("#email").fill("me@example.org");
	await page.locator("#password").fill("hunter2-secret");
	await page.locator("#card").fill("4242424242424242");
	await page.locator("#code").fill("918273");
	await page.locator("#notes").fill("remember-the-milk");

	const named = await page.evaluate(() =>
		Object.fromEntries(
			["email", "password", "card", "code", "remember", "plan", "expiry", "login-tab", "dark", "bold", "notes", "search", "go"].map((id) => [
				id,
				window.__contextpen.describe(document.getElementById(id)).human,
			])
		)
	);
	assert.deepEqual(named, {
		email: 'the field "Email" (filled)',
		password: 'the password field "Password" (filled)',
		card: 'the field "Card number" (filled)',
		code: 'the field "Verification code" (filled)',
		remember: 'the checkbox "Remember me" (checked)',
		plan: 'the dropdown "Plan" (Yearly)',
		expiry: 'the dropdown "Expiry month"',
		"login-tab": 'the tab "Log in" (selected)',
		dark: 'the switch "Dark mode" (off)',
		bold: 'the button "Bold" (pressed)',
		notes: 'the text box "Anything else?" (filled)',
		search: 'the search field "Search the help" (empty)',
		go: 'the button "Sign in"',
	});

	const outline = await page.evaluate(() => window.__contextpen.outline());
	assert.match(outline, /password field "Password" \(filled\)/);
	assert.match(outline, /field "Card number" \(filled\)/);
	assert.match(outline, /field "Verification code" \(filled\)/);
	for (const secret of SECRETS) assert.ok(!outline.includes(secret), `the outline shows "${secret}"`);

	for (const id of ["password", "card", "code"]) assert.ok(await boxElement(page, `#${id}`), `a box round #${id}`);
	await until(async () => /Verification code/.test(await marksText(board)), "the marks to reach the hub");
	const words = await marksText(board);
	assert.match(words, /boxed the password field "Password" \(filled\)/);
	assert.match(words, /boxed the field "Card number" \(filled\)/);
	for (const secret of SECRETS) assert.ok(!words.includes(secret), `the marks show "${secret}"`);
	await page.close();
});

test("hidden words aren't read: a script, a closed <details>, text kept hidden, and the demo's 'Today' on other days", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"hidden",
		`<!doctype html><title>Hidden</title><body style="font:16px system-ui;padding:40px">
		<article id="card" style="border:1px solid #ccc;padding:16px;width:420px">
			<noscript><img src="nothing.png" alt=""></noscript>
			<h3 style="display:none">Old name</h3>
			<h3>Shown name</h3>
			<p id="words">Shown words <span style="visibility:hidden">kept-hidden <b style="visibility:visible">shows-again</b></span>
				<span style="opacity:0">see-through</span>
				<script>window.scriptText = "script-words";</script>
				<style>.nothing { color: red }</style>
			</p>
			<details><summary>More</summary>closed-inside<p>closed-in-a-paragraph</p></details>
		</article>
		<section id="later" style="opacity:0"><h2>Coming up</h2><p>Fades in when it's scrolled to</p></section></body>`
	);
	const read = await page.evaluate(() => ({
		card: window.__contextpen.describe(document.getElementById("card")).human,
		words: window.__contextpen.describe(document.getElementById("words")).label,
		later: window.__contextpen.describe(document.getElementById("later")).human,
		outline: window.__contextpen.outline(),
	}));
	assert.equal(read.card, 'the card "Shown name"');
	assert.equal(read.words, "Shown words shows-again");
	for (const hidden of ["kept-hidden", "see-through", "script-words", "nothing.png", "closed-inside", "closed-in-a-paragraph", "Old name", "color: red"]) {
		assert.ok(!read.words.includes(hidden), `the paragraph's label has "${hidden}"`);
		assert.ok(!read.outline.includes(hidden), `the outline has "${hidden}"`);
	}
	assert.match(read.outline, /shows-again/);
	// A section see-through as a whole, waiting to fade in, is read as it will show.
	assert.equal(read.later, 'the section "Coming up"');
	assert.match(read.outline, /h2 "Coming up"/);
	await page.close();

	// The demo keeps "Today" on every day's heading, shown only on today's.
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "demo-hidden") });
	const demo = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await demo.goto(board.open);
	await connected(board.id);
	const days = await demo.evaluate(() =>
		[...document.querySelectorAll(".day h3")].map((heading) => ({
			today: heading.closest(".day").classList.contains("today"),
			name: heading.firstChild.data.trim(),
			ref: window.__contextpen.describe(heading).ref,
		}))
	);
	const outline = await demo.evaluate(() => window.__contextpen.outline());
	// A picture's <title> has no box of its own, and still names it.
	assert.match(outline, /figure "Two dancers by the water at sunset"/);
	for (const day of days) {
		const line = new RegExp(`\\[${day.ref}\\] h3 "([^"]*)"`).exec(outline);
		assert.ok(line, `the outline lists ${day.name}`);
		assert.equal(line[1], day.today ? `${day.name} Today` : day.name);
	}
	const other = days.find((day) => !day.today);
	const boxed = await boxElement(demo, `.day[data-day="${days.indexOf(other) + 1}"] h3`);
	assert.equal(boxed.reading, `boxed the heading "${other.name}"`);
	await demo.close();
});

test("Claude's quotes: whole words where they show, the place in view first, and the others named", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"plans",
		`<!doctype html><title>Plans</title><body style="font:16px system-ui;margin:0;padding:24px">
		<nav><a id="nav-plans" href="#plans">Plans</a> · <a href="#help">Help</a></nav>
		<p>Planscape is the company. <span style="visibility:hidden">Plans</span> <span style="opacity:0">Plans</span>
			<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Plans</span></p>
		<p id="lone">Only here: a phrase that shows once.</p>
		<div style="height:2400px"></div>
		<h2 id="plans">Plans</h2>
		<section style="opacity:0"><p>Waiting to fade in as it's scrolled to.</p></section>
		<p>The end of the page.</p></body>`
	);
	const drawn = await page.evaluate(() => window.__contextpen.draw({ kind: "circle", target: { quote: "Plans" } }));
	assert.equal(drawn.ok, true, JSON.stringify(drawn));
	assert.match(drawn.drew, /circled the link "Plans" \[e\d+\]/);
	assert.match(drawn.note, /^2 places say "Plans"; circled the link "Plans" \[e\d+\]\. Others: the heading "Plans" \[e\d+\]\. To mark another, name it by its id from the outline\.$/);
	const once = await page.evaluate(() => window.__contextpen.draw({ kind: "underline", target: { quote: "a phrase that shows once" } }));
	assert.equal(once.ok, true, JSON.stringify(once));
	assert.equal(once.note, undefined);
	// Words only in a see-through section (one that fades in as it's scrolled to) are still found.
	const faint = await page.evaluate(() => window.__contextpen.draw({ kind: "underline", target: { quote: "Waiting to fade in" } }));
	assert.equal(faint.ok, true, JSON.stringify(faint));
	// Inside another word, it isn't there.
	const inside = await page.evaluate(() => window.__contextpen.draw({ kind: "circle", target: { quote: "lanscape" } }));
	assert.equal(inside.ok, false);
	// Drawn on by its number, the mark is what's meant: nothing about the other places.
	const again = await page.evaluate((n) => window.__contextpen.draw({ kind: "box", target: { mark: n } }), drawn.mark.n);
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.match(again.drew, /^boxed the link "Plans" \[e\d+\] \(mark #\d+\)$/);
	assert.equal(again.note, undefined);
	await page.close();
});

test("words the page shows apart are whole words: a menu's links with only tags between them, a row of them, a line break", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"apart",
		`<!doctype html><title>Apart</title><body style="font:16px system-ui;margin:0;padding:24px">
		<nav><a href="#classes">Classes</a>
			<a href="#pricing">Pricing</a></nav>
		<div style="display:flex;gap:16px"><a href="#studio">Studio</a><a href="#visit">Visit</a></div>
		<p>Shoes<br>Bags</p>
		<h2>Simple pricing</h2><h2>Studio hours</h2></body>`
	);
	const circle = (quote) => page.evaluate((quote) => window.__contextpen.draw({ kind: "circle", target: { quote } }), quote);
	// A menu's links with only a line's space between their tags, and links side by side in a row: each its own word,
	// found before the same word further down.
	assert.match((await circle("Pricing")).drew, /^circled the link "Pricing" \[e\d+\]$/);
	assert.match((await circle("Studio")).drew, /^circled the link "Studio" \[e\d+\]$/);
	// A line break parts the words either side of it.
	assert.match((await circle("Shoes")).drew, /^circled the words "Shoes" in the text "Shoes Bags" \[e\d+\]$/);
	await page.close();
});

test("finding words on a long page takes linear time", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"long",
		`<!doctype html><title>Long</title><body style="font:14px system-ui;padding:20px"><main id="text"></main>
		<script>
			const words = "the quick brown fox jumps over the lazy dog and keeps on running ";
			document.getElementById("text").innerHTML = Array.from({ length: 4000 }, (_, i) => "<p>" + words + words.slice(0, 30) + i + "</p>").join("");
		</script></body>`
	);
	const ms = await page.evaluate(async () => {
		const start = performance.now();
		const missed = await window.__contextpen.draw({ kind: "circle", target: { quote: "words nowhere on this page" } });
		if (missed.ok) throw new Error("found words that aren't there");
		return performance.now() - start;
	});
	// About 400,000 characters: read in tens of milliseconds, where the old way took over a second.
	assert.ok(ms < 400, `a miss took ${Math.round(ms)} ms`);
	await page.close();
});

const DEEP = `<!doctype html><title>Deep</title><body style="font:16px system-ui;margin:0">
	${"<div>".repeat(14)}
	<div class="cards" style="display:flex;gap:16px;padding:20px">
		${[1, 2, 3].map(() => `<div class="card" style="border:1px solid #999;padding:12px;width:220px"><div><div><p>Same words in every card</p></div></div></div>`).join("")}
	</div>
	${"</div>".repeat(14)}</body>`;

test("a selector names one element, however deep: a mark stays on the card it was drawn on, and after a reload", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("deep", DEEP);
	const unique = await page.evaluate(() =>
		[...document.querySelectorAll("body *")]
			.filter((element) => !element.closest("contextpen-layer,[data-contextpen]"))
			.every((element) => {
				const matches = document.querySelectorAll(window.__contextpen.describe(element).selector);
				return matches.length === 1 && matches[0] === element;
			})
	);
	assert.equal(unique, true, "every element's selector names it alone");

	const boxed = await boxElement(page, ".card:nth-child(3) p");
	const anchored = await page.evaluate(({ id, selector }) => {
		const entry = window.__contextpen.state.marks.get(id);
		return { shift: entry.shift, third: document.querySelector(selector) === document.querySelectorAll(".card p")[2] };
	}, { id: boxed.id, selector: boxed.anchor.selector });
	assert.equal(anchored.third, true, `${boxed.anchor.selector} names the third card's words`);
	assert.deepEqual(anchored.shift, { x: 0, y: 0 }, "the ink stays where it was drawn");

	// Claude draws on the third card by its id.
	const ref = await page.evaluate(() => window.__contextpen.describe(document.querySelectorAll(".card")[2]).ref);
	const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "box", target: ref } });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	/** Where Claude's box is drawn, against where a card is now, once it's drawn again at the card's new width. */
	const claudeBoxOn = (index, width) =>
		until(
			async () =>
				page.evaluate(
					({ index, width }) => {
						const entry = [...window.__contextpen.state.marks.values()].find((one) => one.mark.author === "claude");
						const card = document.querySelectorAll(".card")[index].getBoundingClientRect();
						return Boolean(entry?.drawnBox) && Math.abs(entry.drawnBox.width - width) < 2 && Math.abs(entry.drawnBox.x - (card.left + scrollX)) < 2;
					},
					{ index, width }
				),
			`Claude's box to be drawn again on card ${index + 1}`
		);
	// A card put in before it, so its path now names the new one: drawn again (it changed size), the box stays on
	// the card it was drawn on, by its id.
	await page.evaluate(() => {
		const cards = document.querySelector(".cards");
		cards.insertBefore(cards.children[0].cloneNode(true), cards.children[2]);
		document.querySelectorAll(".card")[3].style.width = "250px";
		window.__contextpen.relayout();
	});
	await claudeBoxOn(3, 250 + 24 + 2);

	// After a reload, ids start again, and the same id may now name another element: its path finds the card.
	await page.reload();
	await connected(board.id);
	await until(
		async () => page.evaluate(() => Boolean([...window.__contextpen.state.marks.values()].find((one) => one.mark.author === "claude")?.drawnBox)),
		"Claude's mark to be drawn again"
	);
	await page.evaluate(() => {
		for (const element of [...document.querySelectorAll("body *")].reverse()) window.__contextpen.describe(element);
		document.querySelectorAll(".card")[2].style.width = "260px";
		window.__contextpen.relayout();
	});
	await claudeBoxOn(2, 260 + 24 + 2);
	await page.close();
});

/** A mark's number once the hub has given it (it numbers the board's marks): the page's guess until then. */
const settledNumber = async (page, board, id) => {
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.some((mark) => mark.id === id), "the mark to reach the hub");
	return page.evaluate((id) => window.__contextpen.state.marks.get(id).mark.n, id);
};

test("drawing on a mark's number goes round what it marked: its words, not the section; an arrow's end", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "demo-marks") });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);

	// A box round a few words of the classes' lede.
	const words = await page.evaluate(() => {
		const paragraph = document.querySelector("#classes .head p");
		paragraph.scrollIntoView({ block: "center" });
		const text = paragraph.firstChild;
		const range = document.createRange();
		range.setStart(text, text.data.indexOf("Small"));
		range.setEnd(text, text.data.indexOf("teachers") + "teachers".length);
		const rect = range.getBoundingClientRect();
		const mark = window.__contextpen.stroke(
			[
				{ x: rect.left + scrollX - 4, y: rect.top + scrollY - 4 },
				{ x: rect.right + scrollX + 4, y: rect.bottom + scrollY + 4 },
			],
			"box"
		);
		return { id: mark.id, reading: mark.reading, width: rect.width };
	});
	assert.match(words.reading, /^boxed "Small groups, real teachers,?" in the section "Classes for every age"$/);

	const drawOn = async (id) => {
		const n = await settledNumber(page, board, id);
		const { data } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: `#${n}` } });
		assert.equal(data.ok, true, JSON.stringify(data));
		return data;
	};
	const drawn = await drawOn(words.id);
	assert.match(drawn.mark.reading, /^circled "Small groups, real teachers,?" in the text /);
	assert.match(drawn.drew, /\(mark #\d+\)$/);
	const box = await page.evaluate((id) => window.__contextpen.state.marks.get(id).drawnBox, drawn.mark.id);
	assert.ok(box.width < words.width * 1.5, `the circle is round the words (${Math.round(box.width)} px), not the section`);

	// An arrow from the heading to the button: drawing on it goes round the button.
	const arrow = await page.evaluate(() => {
		window.scrollTo(0, 0);
		const middle = (selector) => {
			const rect = document.querySelector(selector).getBoundingClientRect();
			return { x: rect.left + rect.width / 2 + scrollX, y: rect.top + rect.height / 2 + scrollY };
		};
		return window.__contextpen.stroke([middle(".hero h1"), middle(".btn-trial")], "arrow").id;
	});
	const onArrow = await drawOn(arrow);
	assert.match(onArrow.mark.reading, /^circled the button "Book a free trial"$/);
	await page.close();
});

/** A box's middle and an ellipse round it, in page points, as a hand would draw it. */
const ringRound = (page, selector, pad = 18) =>
	page.evaluate(
		({ selector, pad }) => {
			const rect = document.querySelector(selector).getBoundingClientRect();
			const cx = rect.left + rect.width / 2 + scrollX;
			const cy = rect.top + rect.height / 2 + scrollY;
			const rx = rect.width / 2 + pad;
			const ry = rect.height / 2 + pad;
			return Array.from({ length: 48 }, (_, i) => ({ x: cx + rx * Math.cos((i / 47) * Math.PI * 2.1), y: cy + ry * Math.sin((i / 47) * Math.PI * 2.1) }));
		},
		{ selector, pad }
	);

const BACKDROP = `<!doctype html><title>Backdrop</title><body style="margin:0;font:18px system-ui">
	<canvas id="bg" aria-label="Backdrop" width="1200" height="800" style="position:fixed;left:0;top:0;width:1200px;height:800px;pointer-events:none"></canvas>
	<main style="position:relative;padding:40px;width:520px"><p id="lede">Every class starts with a warm up and ends with a stretch.</p></main>
	<div id="overlay" style="position:absolute;left:640px;top:40px;pointer-events:none"><h1 id="title" style="margin:0;font-size:44px">Studio nights</h1></div>
	<script>const g = document.getElementById("bg").getContext("2d"); g.fillStyle = "#1d3a8a"; g.fillRect(0, 0, 1200, 800);</script></body>`;

test("a canvas behind the page's words doesn't take the mark: an underline and a loop round a heading in a deaf overlay read the words", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("backdrop", BACKDROP);
	// An underline 5 px under the words, over the canvas behind them.
	const underline = await page.evaluate(() => {
		const text = document.querySelector("#lede").firstChild;
		const range = document.createRange();
		range.setStart(text, 0);
		range.setEnd(text, text.data.indexOf(" and"));
		const rect = range.getBoundingClientRect();
		const y = rect.bottom + scrollY + 5;
		const points = Array.from({ length: 16 }, (_, i) => ({ x: rect.left + scrollX + (rect.width * i) / 15, y }));
		return window.__contextpen.stroke(points, "pen").reading;
	});
	assert.match(underline, /^underlined "Every class starts with a warm up"/);
	assert.doesNotMatch(underline, /canvas/);
	// A loop round a heading in an overlay the pointer goes through.
	const loop = await page.evaluate((points) => window.__contextpen.stroke(points, "pen").reading, await ringRound(page, "#title"));
	assert.equal(loop, 'circled the heading "Studio nights"');
	// Where the page names nothing, the canvas reads it.
	const empty = await page.evaluate(() =>
		window.__contextpen.stroke(Array.from({ length: 40 }, (_, i) => ({ x: 900 + 60 * Math.cos((i / 39) * Math.PI * 2.1), y: 600 + 40 * Math.sin((i / 39) * Math.PI * 2.1) })), "pen").reading
	);
	assert.match(empty, /the canvas "Backdrop"/);
	await page.close();
});

/** Whether Claude's mark's ink shows in the window now. */
const inkInView = (page, id) =>
	page.evaluate((id) => {
		const rect = document.querySelector(`svg g[data-mark="${id}"]`)?.getBoundingClientRect();
		return Boolean(rect && rect.width > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth);
	}, id);

test("Claude's draw scrolls to what it marks: a section taller than the view, a box that scrolls in a page that doesn't, a smooth scroll that stalls, and says when it can't", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const tall = await openPage(
		"tall",
		`<!doctype html><title>Tall</title><body style="margin:0;font:16px system-ui">
		<div style="height:1600px">The top of the page.</div>
		<section id="tall" style="height:150vh;background:#eef2ff"><h2>A long section</h2></section>
		<div style="height:900px"></div>
		<aside id="drawer" style="position:fixed;top:0;right:0;width:220px;height:100vh;transform:translateX(100%);background:#eee">Drawer words</aside></body>`,
		{ width: 1000, height: 700 }
	);
	const drawn = await tall.page.evaluate(() => window.__contextpen.draw({ kind: "box", target: { selector: "#tall" } }));
	assert.equal(drawn.ok, true, JSON.stringify(drawn));
	assert.equal(drawn.offscreen, undefined);
	assert.ok(await inkInView(tall.page, drawn.mark.id), "the box round the tall section shows");
	const top = await tall.page.evaluate(() => document.querySelector("#tall").getBoundingClientRect().top);
	assert.ok(top >= 0 && top < 700 * 0.2, `the section's top is near the view's (${Math.round(top)} px)`);
	// A drawer slid off the screen on a fixed layer: no scrolling brings it in, and the answer says so.
	const away = await tall.page.evaluate(() => window.__contextpen.draw({ kind: "circle", target: { selector: "#drawer" } }));
	assert.equal(away.ok, true, JSON.stringify(away));
	assert.equal(away.offscreen, true);
	await tall.page.close();

	const boxed = await openPage(
		"scroller",
		`<!doctype html><title>Scroller</title><body style="margin:0;overflow:hidden;font:16px system-ui">
		<main id="main" style="height:100vh;overflow:auto"><div style="height:2000px">The start of the panel.</div>
		<p id="far">Far down in the panel</p><div style="height:900px"></div></main></body>`,
		{ width: 1000, height: 700 }
	);
	const far = await boxed.page.evaluate(() => window.__contextpen.draw({ kind: "underline", target: { quote: "Far down in the panel" } }));
	assert.equal(far.ok, true, JSON.stringify(far));
	assert.equal(far.offscreen, undefined);
	assert.ok((await boxed.page.evaluate(() => document.querySelector("#main").scrollTop)) > 1000, "the panel scrolled");
	assert.ok(await inkInView(boxed.page, far.mark.id), "the underline shows");
	// The tray's way to a mark scrolls the panel back to it too.
	await boxed.page.evaluate(() => (document.querySelector("#main").scrollTop = 0));
	await until(async () => !(await inkInView(boxed.page, far.mark.id)), "the underline to scroll away with the panel");
	await boxed.page.evaluate((id) => window.__contextpen.reveal(id), far.mark.id);
	await until(() => inkInView(boxed.page, far.mark.id), "the underline to come back into view");
	await boxed.page.close();

	// A smooth scroll that gets nowhere, as on a page too busy to draw it: the draw still ends with what it marks in
	// view, gone the rest of the way at once.
	const stalled = await openPage(
		"stalled",
		`<!doctype html><title>Stalled</title><body style="margin:0;font:16px system-ui"><div style="height:2400px">The top.</div>
		<p>The words at the end</p><div style="height:600px"></div></body>`,
		{ width: 1000, height: 700 },
		{
			script: `{
				const own = window.scrollTo.bind(window);
				window.scrollTo = (options) => { if (options?.behavior !== "smooth") own(options); };
				const element = Element.prototype.scrollTo;
				Element.prototype.scrollTo = function (options) { if (options?.behavior !== "smooth") element.call(this, options); };
			}`,
		}
	);
	const end = await stalled.page.evaluate(() => window.__contextpen.draw({ kind: "underline", target: { quote: "The words at the end" } }));
	assert.equal(end.ok, true, JSON.stringify(end));
	assert.equal(end.offscreen, undefined);
	assert.ok(await inkInView(stalled.page, end.mark.id), "the underline shows");
	await stalled.page.close();
});

const MENU = `<!doctype html><html><head><title>Menu</title><style>
body { font: 16px system-ui; margin: 0; min-height: 3000px; }
nav { position: sticky; top: 0; display: flex; gap: 24px; padding: 20px 40px; background: #fff; border-bottom: 1px solid #ddd; }
.shop { position: relative; }
.shop .menu { display: none; position: absolute; top: 24px; left: 0; padding: 8px 12px; background: #fff; border: 1px solid #ddd; }
.shop:hover .menu { display: block; }
</style></head><body><nav><div class="shop">Shop<div class="menu"><a href="#">Shoes</a><br><a href="#">Bags</a></div></div><a href="#">About</a></nav>
<main style="padding:40px"><h1>Welcome</h1></main></body></html>`;

test("a mark on a menu that closes stays where it was drawn, faint, through scrolling and a reload, and comes back when it's hovered or held open again", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("menu", MENU, { width: 1000, height: 700 });
	const shop = await page.locator(".shop").boundingBox();
	await page.mouse.move(shop.x + 8, shop.y + 8);
	await page.keyboard.press("f");
	await page.mouse.move(600, 500, { steps: 4 });
	const menu = await page.locator(".shop .menu").boundingBox();
	const mark = await page.evaluate((box) => window.__contextpen.stroke([{ x: box.x - 6, y: box.y - 6 }, { x: box.x + box.width + 6, y: box.y + box.height + 6 }], "box"), menu);
	assert.match(mark.reading, /held hovered$/);
	/** Where the mark's number is on the page, and whether it shows as faint. */
	const badge = () =>
		page.evaluate((id) => {
			const element = window.__contextpen.state.marks.get(id)?.badge;
			if (!element) return null;
			const rect = element.getBoundingClientRect();
			return { x: Math.round(rect.left + scrollX), y: Math.round(rect.top + scrollY), faint: element.classList.contains("offstage"), title: element.title };
		}, mark.id);
	const drawn = await badge();
	assert.equal(drawn.faint, false);
	// Claude circles a link in the held menu too.
	const { data: circled } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "Bags" } });
	assert.equal(circled.ok, true, JSON.stringify(circled));
	/** Where Claude's ink is on the page, and whether it's faint; null while it isn't drawn. */
	const ink = () =>
		page.evaluate(() => {
			const entry = [...window.__contextpen.state.marks.values()].find((one) => one.mark.author === "claude");
			const group = entry?.group;
			if (!group?.childNodes.length) return null;
			const rect = group.getBoundingClientRect();
			return { x: Math.round(rect.left + scrollX), y: Math.round(rect.top + scrollY), faint: group.getAttribute("opacity") === "0.3" };
		});
	const inked = await ink();
	assert.equal(inked.faint, false);

	// Let go: the menu closes, and the marks stay put, faint, the person's saying why.
	await page.keyboard.press("f");
	await until(async () => (await badge()).faint && (await ink()).faint, "the marks to go faint");
	const closed = await badge();
	assert.deepEqual([closed.x, closed.y], [drawn.x, drawn.y]);
	assert.match(closed.title, /on something not showing now$/);
	assert.deepEqual([(await ink()).x, (await ink()).y], [inked.x, inked.y], "Claude's ink stays round where the link was");
	// Scrolled, with the menu in a sticky bar: still where they were drawn, not at the screen's corner.
	await page.mouse.wheel(0, 400);
	await until(async () => (await page.evaluate(() => scrollY)) >= 300, "the page to scroll");
	await page.waitForTimeout(200);
	assert.deepEqual([(await badge()).x, (await badge()).y], [drawn.x, drawn.y]);
	assert.deepEqual([(await ink()).x, (await ink()).y], [inked.x, inked.y]);

	// Loaded again, with the menu closed: the person's mark is drawn where it was, faint; Claude's waits for the menu.
	await settledNumber(page, board, mark.id);
	await page.reload();
	await connected(board.id);
	await until(async () => Boolean(await badge()), "the mark to be drawn again");
	const again = await badge();
	assert.deepEqual([again.x, again.y, again.faint], [drawn.x, drawn.y, true]);
	assert.equal(await ink(), null, "no ink round a link that isn't showing");

	// Hovered open, without F, the person's mark shows in full; closed again, it's faint again. The scroll back to the
	// top settles first: it places the marks again of its own accord.
	await page.evaluate(() => window.scrollTo(0, 0));
	await page.waitForTimeout(300);
	assert.equal((await badge()).faint, true, "faint before the menu is hovered");
	const hovered = await page.locator(".shop").boundingBox();
	await page.mouse.move(hovered.x + 8, hovered.y + 8);
	await until(async () => !(await badge()).faint, "the mark to show with the menu hovered open");
	await page.mouse.move(600, 500, { steps: 4 });
	await until(async () => (await badge()).faint, "the mark to go faint with the menu closed again");

	// Held open again, both are on the menu, where the menu is now.
	await page.evaluate(() => window.scrollTo(0, 0));
	const shopNow = await page.locator(".shop").boundingBox();
	await page.mouse.move(shopNow.x + 8, shopNow.y + 8);
	await page.keyboard.press("f");
	await until(async () => !(await badge()).faint && (await ink())?.faint === false, "the marks to show again");
	assert.deepEqual([(await badge()).x, (await badge()).y], [drawn.x, drawn.y]);
	const back = await ink();
	assert.ok(Math.abs(back.x - inked.x) <= 2 && Math.abs(back.y - inked.y) <= 2, `Claude's ink is round the link again (${JSON.stringify(back)} against ${JSON.stringify(inked)})`);
	await page.close();
});

test("a draw that fails leaves nothing on the page and takes no number: a miss, a target with no place, and one that throws", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"misses",
		`<!doctype html><title>Misses</title><body style="font:16px system-ui;padding:40px"><h1>Sound check</h1><div id="track" style="width:400px;height:40px;background:#ddd"></div></body>`
	);
	const failed = await page.evaluate(async () => {
		const kit = window.__contextpen;
		const track = document.querySelector("#track");
		// A surface whose moments have no place on the screen (a sound's hidden video measures as nothing), and one
		// whose rects throw.
		kit.registerSurface(track, {
			resolveTarget: (target) => {
				if (target.at === 3) return { ok: true, element: track, key: "at:3", rects: () => [{ x: NaN, y: NaN, width: NaN, height: NaN }], description: { human: "the moment 0:03", context: "the moment 0:03" }, stored: { at: 3 } };
				if (target.at === 9) return { ok: true, element: track, key: "at:9", rects: () => { throw new Error("no frames here"); }, description: { human: "the moment 0:09", context: "the moment 0:09" }, stored: { at: 9 } };
				return null;
			},
		});
		const answers = [];
		for (const target of [{ quote: "words nowhere on this page" }, { at: 3 }, { at: 9 }]) answers.push(await kit.draw({ kind: "circle", target, label: "here" }));
		return { answers, marks: kit.state.marks.size, seq: kit.state.seq, ink: document.querySelectorAll("svg g[data-mark]").length };
	});
	assert.deepEqual(failed.answers.map((answer) => answer.ok), [false, false, false]);
	assert.equal(failed.answers[1].error, "That isn't on the screen.");
	assert.match(failed.answers[2].error, /^Couldn't draw that: no frames here/);
	assert.deepEqual({ marks: failed.marks, seq: failed.seq, ink: failed.ink }, { marks: 0, seq: 0, ink: 0 });
	// The person's next mark is number 1, here and at the hub: its badge doesn't flip.
	const mark = await boxElement(page, "h1");
	assert.equal(mark.n, 1);
	assert.equal(await settledNumber(page, board, mark.id), 1);
	await page.close();
});

const NAMED_THREE = `<!doctype html><html><head><meta charset="utf-8"><title>Stage</title><style>body { margin: 0; } canvas { display: block; }</style></head><body>
<script type="module">
import * as THREE from "./three.js";
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setSize(640, 400);
renderer.domElement.className = "stage";
document.body.append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color("#f4f4f5");
const camera = new THREE.PerspectiveCamera(50, 640 / 400, 0.1, 100);
camera.position.set(0, 1, 6);
const ball = new THREE.Mesh(new THREE.SphereGeometry(0.6, 16, 12), new THREE.MeshBasicMaterial({ color: "#e5484d" }));
ball.name = "Ball";
scene.add(ball);
const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
	ball.position.x = Math.sin(clock.getElapsedTime() * 3) * 2;
	renderer.render(scene, camera);
});
window.ready = true;
</script></body></html>`;

test("a three.js scene's canvas is named in a recording as its film is", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "stage");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "three.js"), readFileSync(join(ROOT, "web/vendor/three/three.js")));
	const { page, board } = await openPage("stage", NAMED_THREE, { width: 800, height: 600 });
	await page.waitForFunction(() => window.ready === true);
	if (!(await page.evaluate(() => Boolean(document.querySelector("canvas")?.getContext("webgl2") ?? document.querySelector("canvas")?.getContext("webgl"))))) {
		await page.close();
		return t.skip("no WebGL in this browser");
	}
	const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 1.2 } });
	assert.equal(status, 200, JSON.stringify(data));
	const { trace } = (await call(`/api/recordings/${data.recording}`)).data;
	const film = trace.films?.[0]?.selector;
	assert.equal(film, ".stage");
	assert.ok(trace.three?.objects?.length, "the ball moved");
	for (const object of trace.three.objects) assert.equal(object.canvas, film);
	// A mark drawn on the canvas names it by the kit's own selector, kept with the film: its part of the recording has
	// the film and the scene's objects.
	const path = trace.films[0].path;
	assert.ok(path && path !== film, `the kit's own selector stays with the film: ${path}`);
	const words = traceText(trace, { selector: path });
	assert.match(words, /\(css: \.stage, \d+×\d+\) — a canvas/, words);
	assert.match(words, /the three\.js mesh Ball .*— moved:/, words);
	await page.close();
});

/** Waits for the page to load again (its marker gone); the page may be mid-load when asked. */
const reloaded = (page) =>
	until(async () => {
		try {
			return (await page.evaluate(() => window.stayed)) === undefined && (await page.evaluate(() => Boolean(window.__contextpen?.state.connected)));
		} catch {
			return false;
		}
	}, "the page to load again", 15_000);

test("Claude's change to its page waits while the person records or writes in a review, says so, and the review comes back after", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const html = (words) => `<!doctype html><title>Changing</title><body style="font:16px system-ui;padding:40px"><h1>${words}</h1><button class="go">Go</button></body>`;
	const { page, board } = await openPage("changing", html("First"), { width: 1000, height: 700 });
	const file = join(CWD, "changing", "index.html");
	const toast = page.locator(".toast", { hasText: "Claude changed the page" });

	// Recording: the change waits, and the page says so.
	await page.evaluate(() => (window.stayed = true));
	await page.locator('.dock [data-action="record"]').click();
	await page.locator('.rec-menu [data-record="now"]').click();
	await page.locator('.dock [data-action="record"].recording').waitFor();
	writeFileSync(file, html("Second"));
	await toast.waitFor();
	await page.waitForTimeout(1_200);
	assert.equal(await page.evaluate(() => window.stayed), true, "not loaded again while recording");
	// Stopped, the recording is kept and its review opens; with nothing written in it, the page loads the change,
	// and the review opens again on it.
	await page.locator('.dock [data-action="record"]').click();
	await reloaded(page);
	assert.equal(await page.locator("h1").textContent(), "Second");
	await page.locator(".rec").waitFor({ timeout: 15_000 });

	// Something written in the review: the next change waits, until the person loads it; what they wrote comes back.
	await page.evaluate(() => (window.stayed = true));
	await page.locator(".rec form input").fill("the button should fade in");
	await page.locator(".rec form input").blur();
	writeFileSync(file, html("Third"));
	await toast.waitFor();
	await page.waitForTimeout(1_200);
	assert.equal(await page.evaluate(() => window.stayed), true, "not loaded again over a comment being written");
	const toastBox = await toast.boundingBox();
	const bar = await page.locator(".versions").boundingBox();
	assert.ok(toastBox.y >= bar.y + bar.height, "the toast shows below the versions");
	await toast.locator("button", { hasText: "Reload" }).click();
	await reloaded(page);
	assert.equal(await page.locator("h1").textContent(), "Third");
	await page.locator(".rec").waitFor({ timeout: 15_000 });
	assert.equal(await page.locator(".rec form input").inputValue(), "the button should fade in");
	await page.close();
});

test("Claude's change to its page waits while the person types in a field of the page, and loads once they leave it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const html = (words) => `<!doctype html><title>Typing</title><body style="font:16px system-ui;padding:40px"><h1>${words}</h1><input class="ask" aria-label="Ask"></body>`;
	const { page } = await openPage("typing", html("First"), { width: 1000, height: 700 });
	await page.evaluate(() => (window.stayed = true));
	await page.locator("input.ask").fill("what they were typing");
	writeFileSync(join(CWD, "typing", "index.html"), html("Second"));
	await page.locator(".toast", { hasText: "Claude changed the page" }).waitFor();
	await page.waitForTimeout(1_000);
	assert.equal(await page.evaluate(() => window.stayed), true, "not loaded again over words being typed");
	await page.locator("input.ask").blur();
	await reloaded(page);
	assert.equal(await page.locator("h1").textContent(), "Second");
	await page.close();
});

/** Keeps every toast the kit shows from now on, in `window.toasts`: its words, without its button. */
const recordToasts = (page) =>
	page.evaluate(() => {
		window.toasts = [];
		const toast = document.querySelector("contextpen-layer").shadowRoot.querySelector(".toast");
		new MutationObserver(() => window.toasts.push(toast.firstChild?.textContent ?? "")).observe(toast, { childList: true });
	});

/** The notes on the page's marks, in the order the marks were made. */
const notesOf = (page) => page.evaluate(() => [...window.__contextpen.state.marks.values()].map((entry) => entry.mark.note));

test("a tool's letter right after a stroke is the next tool unless more is typed: no one-letter notes, and no page text selected", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"letters",
		`<!doctype html><title>Letters</title><body style="font:18px system-ui;padding:40px">
		<h1>Studio timetable</h1>
		<p id="one">Classes start at six every evening, and the studio opens an hour before.</p>
		<p id="two" style="margin-top:60px">Book a place by Friday to keep it for the month.</p>
		<p id="three" style="margin-top:60px">Bring water, and shoes you can dance in.</p></body>`
	);
	/** An underline drawn by hand under a paragraph's first words. */
	const underline = async (selector) => {
		const box = await page.locator(selector).boundingBox();
		const y = box.y + box.height + 3;
		await page.mouse.move(box.x + 4, y);
		await page.mouse.down();
		for (let i = 1; i <= 10; i += 1) await page.mouse.move(box.x + 4 + i * 16, y, { steps: 2 });
		await page.mouse.up();
	};
	const caret = page.locator(".ink-text.editing:focus");
	const inHand = () => page.locator('.dock [data-tool][aria-pressed="true"]').getAttribute("data-tool");

	await page.keyboard.press("p");
	await underline("#one");
	await caret.waitFor();
	// P again, into the note box by the mark: it types, the pen is in hand, and the box says what's what.
	await page.keyboard.press("p");
	assert.equal(await caret.textContent(), "p");
	assert.equal(await inHand(), "pen");
	assert.equal(await caret.getAttribute("data-hint"), "Pen: drag to draw · or keep typing a note");
	await underline("#two");
	await caret.waitFor();
	assert.deepEqual(await notesOf(page), ["", ""], "two marks, and no note on either");
	assert.equal(await page.evaluate(() => getSelection().toString()), "", "no page text selected");

	// More typing: it's a note, and the pointer is back in hand.
	await page.keyboard.type("please fix");
	assert.equal(await inHand(), "pointer");
	await page.keyboard.press("Enter");
	assert.deepEqual(await notesOf(page), ["", "please fix"]);

	// V, then a click on the page: the pointer, and no note "v".
	await page.keyboard.press("p");
	await underline("#three");
	await caret.waitFor();
	await page.keyboard.press("v");
	await page.mouse.click(700, 520);
	await until(async () => (await page.locator(".ink-text.editing").count()) === 0, "the note box to go");
	assert.deepEqual(await notesOf(page), ["", "please fix", ""]);
	assert.equal(await inHand(), "pointer");
	await until(async () => /please fix/.test(await marksText(board)), "the note to reach the hub");
	assert.doesNotMatch(await marksText(board), /note: "[pv]"/);
	await page.close();
});

test("⌘Z after a note takes the note back, not the mark nor a newer one; a note keeps its lines, on the page and for Claude", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"notes",
		`<!doctype html><title>Notes</title><body style="font:18px system-ui;padding:40px">
		<h1 id="first">First heading</h1><p style="margin-top:160px"><button id="second">Second button</button></p></body>`
	);
	const one = await boxElement(page, "#first");
	const two = await boxElement(page, "#second");
	const noteOf = (id) => page.evaluate((id) => window.__contextpen.state.marks.get(id)?.mark.note ?? null, id);
	const hubNote = async (id) => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.find((mark) => mark.id === id)?.note;
	const undoKey = process.platform === "darwin" ? "Meta+z" : "Control+z";

	// A note on the first mark, in two paragraphs: Shift+Enter makes the lines, and too many empty ones close up.
	await page.evaluate((id) => window.__contextpen.editNote(id), one.id);
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("Make it bigger");
	for (let i = 0; i < 3; i += 1) await page.keyboard.press("Shift+Enter");
	await page.keyboard.type("and   bolder");
	await page.keyboard.press("Enter");
	const written = "Make it bigger\n\nand bolder";
	assert.equal(await noteOf(one.id), written);
	await page.locator(".toast", { hasText: "Note saved" }).waitFor();
	assert.equal(await page.evaluate((id) => window.__contextpen.state.marks.get(id).note.querySelector(".said").innerText, one.id), written);
	await until(async () => (await hubNote(one.id)) === written, "the note to reach the hub with its lines");

	// ⌘Z: the note goes back to none, and both marks stay.
	await page.keyboard.press(undoKey);
	await until(async () => (await noteOf(one.id)) === "", "the note to go back");
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 2);
	assert.equal(await noteOf(two.id), "");
	assert.equal(await page.evaluate((id) => window.__contextpen.state.marks.get(id).note, one.id), null, "no ink text left");
	await until(async () => (await hubNote(one.id)) === "", "the hub to hear the note went");
	// ⌘Z again takes back the newest mark; the first stays.
	await page.keyboard.press(undoKey);
	await until(async () => (await page.evaluate(() => window.__contextpen.state.marks.size)) === 1, "the newer mark to come off");
	assert.equal(await page.evaluate((id) => window.__contextpen.state.marks.has(id), one.id), true);
	await page.close();
});

test("'Clear resolved' clears them in one go: one toast, one call to the hub, and one Undo brings them all back", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"resolved",
		`<!doctype html><title>Resolved</title><body style="font:18px system-ui;padding:40px"><h1 id="a">Alpha</h1><h2 id="b">Beta</h2><h3 id="c">Gamma</h3></body>`
	);
	for (const selector of ["#a", "#b", "#c"]) await boxElement(page, selector);
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.length === 3, "the marks to reach the hub");
	await call("/api/marks/take", { board: board.id });
	assert.equal((await call("/api/clear", { board: board.id, marks: [1, 2], answer: "Done" })).data.resolved, 2);
	await until(async () => (await page.locator(".badge.resolved").count()) === 2, "two marks to show resolved");
	const clears = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/clear") clears.push(request.postDataJSON());
	});
	await recordToasts(page);
	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray footer button", { hasText: "Clear resolved (2)" }).click();
	await page.locator(".toast", { hasText: "Cleared 2 resolved marks" }).waitFor();
	await until(async () => clears.length === 1, "the clear to reach the hub");
	await page.waitForTimeout(300);
	assert.equal(clears.length, 1, "one call to the hub");
	assert.equal(clears[0].ids.length, 2);
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 1);
	assert.deepEqual(await page.evaluate(() => window.toasts.filter((words) => /^(Cleared|Erased)/.test(words))), ["Cleared 2 resolved marks"]);
	await page.locator(".toast button", { hasText: "Undo" }).click();
	await until(async () => (await page.evaluate(() => window.__contextpen.state.marks.size)) === 3, "Undo to bring both back");
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.length === 3, "the hub to have them back");
	await page.close();
});

test("a mark the hub won't keep says so: not counted, listed as not kept with Retry, said once, and not sent again on its own", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "demo-full") });
	// A board full of marks: 500 of Claude's, as many as a board keeps.
	for (let start = 0; start < 500; start += 50) {
		await Promise.all(Array.from({ length: 50 }, (_, i) => call("/api/marks", { board: board.id, author: "claude", kind: "circle", reading: `circled thing ${start + i}` })));
	}
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);
	await until(async () => (await page.evaluate(() => window.__contextpen.state.marks.size)) === 500, "the board's marks on the page");
	await recordToasts(page);
	const posts = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && new URL(request.url()).pathname === "/api/marks") posts.push(request.postDataJSON().id);
	});
	const refused = (id) => page.evaluate((id) => window.__contextpen.state.marks.get(id)?.refused ?? null, id);
	const full = "this board has 500 marks already: clear some first.";

	const first = await boxElement(page, ".hero h1");
	await page.locator(".toast", { hasText: "Your mark wasn't kept" }).waitFor();
	assert.deepEqual(await page.evaluate(() => window.toasts), [`Your mark wasn't kept: ${full}`]);
	// Its Show opens the list of marks.
	await page.locator(".toast button", { hasText: "Show" }).click();
	await page.locator(".tray.open").waitFor();
	const second = await boxElement(page, ".btn-trial");
	await until(async () => (await refused(second.id)) === full, "the second mark to be refused too");
	assert.equal(await refused(first.id), full);
	assert.equal(await page.evaluate(() => window.toasts.filter((words) => /wasn't kept/.test(words)).length), 1, "said once for one reason");
	// Neither waits: no count on the dock, no Send; their numbers say they weren't kept.
	assert.equal(await page.locator(".dock .count").isHidden(), true);
	assert.equal(await page.locator(".dock .send").isHidden(), true);
	assert.equal(await page.locator(".badge.refused").count(), 2);
	assert.match(await page.evaluate((id) => window.__contextpen.state.marks.get(id).badge.title, first.id), / · not kept: this board has 500 marks already/);
	// The list says why, with Retry and Erase.
	await page.locator(".tray header span", { hasText: "2 not kept by the hub: Retry, or erase them" }).waitFor();
	const row = page.locator(".tray li.refused").first();
	assert.equal(await row.locator(".state").textContent(), `Not kept: ${full}`);
	assert.equal(await row.locator(".go").textContent(), "Retry");
	assert.equal(await row.locator(".x").count(), 1);

	// The line drops and comes back: the hub isn't sent them again.
	posts.length = 0;
	await stopHub();
	await page.waitForFunction(() => !window.__contextpen.state.connected, null, { timeout: 15_000 });
	await startHub();
	await page.waitForFunction(() => window.__contextpen.state.connected, null, { timeout: 20_000 });
	await page.waitForTimeout(800);
	assert.deepEqual(posts, [], "no refused mark sent again on its own");

	// With room made, Retry keeps it.
	await call("/api/clear", { board: board.id, who: "claude" });
	await until(async () => (await page.evaluate(() => window.__contextpen.state.marks.size)) === 2, "Claude's marks to go");
	await page.locator(".tray li.refused .go").first().click();
	await page.locator(".toast", { hasText: /^Mark \d+ is kept now/ }).waitFor();
	assert.equal(await refused(first.id), null);
	assert.equal(await page.locator(".tray li.refused").count(), 1);
	await page.locator(".dock .count", { hasText: "1" }).waitFor();
	assert.equal(await page.locator(".badge.refused").count(), 1);
	await page.close();
});

/** Waits for a page that may be loading again to come back connected, on another board than `board`. */
const onNewBoard = (page, board) =>
	until(async () => {
		try {
			return await page.evaluate((old) => Boolean(window.__contextpen?.state.connected) && window.__contextpen.state.board !== old, board);
		} catch {
			return false;
		}
	}, "the page to load again on a new board", 15_000);

test("a board the hub forgot says so on its page, stops reaching for it, and gives the keys back; the demo's Reload starts a new one", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "demo-forgotten") });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);
	await boxElement(page, ".hero h1");
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.length === 1, "the mark to reach the hub");
	const lines = [];
	page.on("websocket", (socket) => lines.push(socket.url()));
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/events") lines.push(request.url());
	});

	assert.equal((await call("/api/forget", { board: board.id })).data.forgotten, 1);
	// The next mark finds no board, if the hub hasn't said so already.
	await boxElement(page, ".btn-trial");
	await page.locator(".dock .gone").waitFor();
	assert.equal(await page.locator(".dock .gone .words").textContent(), "This board was forgotten. Reload to start a new one.");
	assert.equal(await page.locator('.dock [data-tool="pen"]').isHidden(), true, "no tools on a forgotten board");
	assert.equal(await page.locator(".dock .send").isHidden(), true);
	// Quiet: no line tried again, and no word of the hub being away (it isn't).
	const tried = lines.length;
	await page.waitForTimeout(5_500);
	assert.equal(lines.length, tried, "no new line to the hub");
	assert.equal(await page.locator(".offline").isHidden(), true);
	// The page's keys are its own: P isn't the pen.
	await page.keyboard.press("p");
	assert.equal(await page.evaluate(() => window.__contextpen.state.tool), "pointer");

	// The demo loads again on a new board.
	await page.locator(".dock .gone button", { hasText: "Reload" }).click();
	await onNewBoard(page, board.id);
	assert.equal(await page.locator('.dock [data-tool="pen"]').isVisible(), true);
	assert.equal(await page.locator(".dock .gone").isHidden(), true);
	await page.close();

	// A page Claude opened goes from the hub with its board: only Claude opens it again, so there's no Reload.
	const other = await openPage("forgotten-page", `<!doctype html><title>Gone soon</title><body style="padding:40px"><h1>Gone soon</h1></body>`);
	await call("/api/forget", { board: other.board.id });
	await boxElement(other.page, "h1");
	await other.page.locator(".dock .gone").waitFor();
	assert.equal(await other.page.locator(".dock .gone .words").textContent(), "This board was forgotten: ask Claude to open this again to mark it up.");
	assert.equal(await other.page.locator(".dock .gone button").isHidden(), true);
	await other.page.close();
});

test("a board in no project says so wherever it would promise the marks go; given one, it says Claude is listening", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const NO_PROJECT = "This board isn't in a project yet: open it from Claude Code, or choose its project on the ContextPen home page";
	const { data: board } = await call("/api/boards", { target: "demo" });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);
	await page.locator(`.dock .claude[title="${NO_PROJECT}"]`).waitFor();
	await boxElement(page, ".hero h1");
	await page.locator(".dock .send").waitFor();
	assert.equal(await page.locator(".dock .send").getAttribute("title"), NO_PROJECT);
	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray header span", { hasText: `1 waiting. ${NO_PROJECT}` }).waitFor();
	await page.evaluate(() => window.__contextpen.send());
	await page.locator(".toast", { hasText: NO_PROJECT }).waitFor();

	// Given a project a session listens in, the page hears so.
	const cwd = join(HOME, "given");
	mkdirSync(cwd, { recursive: true });
	await call("/api/inbox", { cwd });
	const given = await call(`/api/boards/${board.id}/project`, { cwd });
	assert.equal(given.status, 200, JSON.stringify(given.data));
	await page.locator('.dock .claude[title="Claude has this project open: Send, or your marks go with your next message"]').waitFor();
	assert.equal(await page.locator(".dock .send").getAttribute("title"), "Send this mark to Claude now (⌘↵)");
	await page.locator(".tray header span", { hasText: "1 waiting: Send (⌘↵), or they go with your next message" }).waitFor();
	await page.close();
});

test("a page that can't reach its hub says so within seconds, however often it tries; one the hub turns down says why, and asks less often", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// A page of the person's own, carrying the kit: it opens a board for itself as it loads.
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><title>Own page</title><body style="padding:60px"><h1>Own page</h1><script type="module" src="${HUB}/kit.js?cwd=${encodeURIComponent(CWD)}"></script></body>`);
	});
	await new Promise((done) => site.listen(0, "127.0.0.1", done));
	const address = `http://127.0.0.1:${site.address().port}/`;
	/** When the page asked the hub for its board, each time. */
	const asks = (page) => {
		const times = [];
		page.on("request", (request) => {
			if (request.method() === "POST" && new URL(request.url()).pathname === "/api/boards") times.push(Date.now());
		});
		return times;
	};
	const away = await browser.newPage();
	const refused = await browser.newPage();
	try {
		await Promise.all([
			(async () => {
				// No hub to be had: board after board isn't made, and the banner shows all the same, within seconds.
				await away.route(`${HUB}/api/boards`, (route) => route.abort());
				const started = Date.now();
				await away.goto(address);
				await away.locator(".offline", { hasText: "ContextPen isn't running" }).waitFor({ timeout: 10_000 });
				assert.ok(Date.now() - started < 7_000, `the banner took ${Date.now() - started} ms`);
				// The hub back: the board opens, and the banner goes.
				await away.unroute(`${HUB}/api/boards`);
				await away.waitForFunction(() => window.__contextpen?.state.connected, null, { timeout: 15_000 });
				assert.equal(await away.locator(".offline").isHidden(), true);
			})(),
			(async () => {
				// A hub that won't open a board for the page: the page says why, and asks again less often each time.
				await refused.route(`${HUB}/api/boards`, (route) =>
					route.request().method() === "POST"
						? route.fulfill({ status: 403, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ ok: false, error: "A page opens a board for itself only." }) })
						: route.continue()
				);
				const times = asks(refused);
				await refused.goto(address);
				await refused.locator(".offline:not([hidden])").waitFor({ timeout: 5_000 });
				assert.equal(await refused.locator(".offline").textContent(), "ContextPen couldn't open a board for this page: a page opens a board for itself only.");
				await until(async () => times.length >= 3, "a third try", 15_000);
				const gaps = times.slice(1).map((time, index) => time - times[index]);
				assert.ok(gaps[1] > gaps[0] + 1_500, `the tries came ${gaps.join(" and ")} ms apart`);
			})(),
		]);
	} finally {
		await away.close();
		await refused.close();
		site.close();
	}
});

/** A recording's newest first, as the hub lists a board's. */
const recordingsOf = async (board) => (await call(`/api/recordings?board=${board.id}`)).data.recordings;
/** Records from now as the person does, for a moment, and waits for the review that opens. */
const recordFromNow = async (page, ms = 500) => {
	await page.locator('.dock [data-action="record"]').click();
	await page.locator('.rec-menu [data-record="now"]').click();
	await page.locator('.dock [data-action="record"].recording').waitFor();
	await page.waitForTimeout(ms);
	await page.locator('.dock [data-action="record"]').click();
	await page.locator(".rec").waitFor({ timeout: 15_000 });
};

test("Record again records as the recording under review was, from now or from the page's start, whatever was recorded last", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"again",
		`<!doctype html><title>Again</title><style>@keyframes turn { to { transform: rotate(360deg); } } .spin { width: 40px; height: 40px; background: #e5484d; animation: turn 1s linear infinite; }</style>
		<body style="font:16px system-ui;padding:40px"><h1>Again</h1><div class="spin"></div></body>`,
		{ width: 1000, height: 700 }
	);
	// The person records from now; then Claude records from the page's start, which loads it again.
	await recordFromNow(page);
	await page.locator(".rec .close").click();
	const [fromNow] = await recordingsOf(board);
	const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", reload: true, seconds: 1 } });
	assert.equal(status, 200, JSON.stringify(data));
	await page.waitForFunction(() => window.__contextpen?.state.connected);

	// The person's recording, reviewed after Claude's: Record again records from now, without loading again.
	await page.evaluate(() => (window.stayed = true));
	await page.evaluate(async (id) => {
		await window.__contextpen.openRecording(id);
	}, fromNow.id);
	await page.locator(".rec .again").click();
	await page.locator('.dock [data-action="record"].recording').waitFor();
	await page.waitForTimeout(400);
	assert.equal(await page.evaluate(() => window.stayed), true, "recorded from now, in this load of the page");
	await page.locator('.dock [data-action="record"]').click();
	await page.locator(".rec").waitFor({ timeout: 15_000 });
	await page.locator(".rec .close").click();
	assert.equal((await call(`/api/recordings/${(await recordingsOf(board))[0].id}`)).data.trace.fromStart, false);

	// Claude's, reviewed after that one: Record again loads the page and records from its start.
	await page.evaluate(async (id) => {
		await window.__contextpen.openRecording(id);
	}, data.recording);
	await page.locator(".rec .again").click();
	await reloaded(page);
	await page.locator('.dock [data-action="record"].recording').waitFor();
	await page.locator('.dock [data-action="record"]').click();
	await page.locator(".rec").waitFor({ timeout: 15_000 });
	assert.equal((await call(`/api/recordings/${(await recordingsOf(board))[0].id}`)).data.trace.fromStart, true);
	await page.close();
});

/** Canvases that change every frame, as a game's or a chart's do: a recording films each one in sight. */
const CANVASES = (count, size) => `<!doctype html><html><head><meta charset="utf-8"><title>Canvases</title>
<style>body { margin: 20px; font: 16px system-ui; display: flex; gap: 16px; flex-wrap: wrap; } canvas { display: block; border: 1px solid #ddd; }</style></head>
<body>${Array.from({ length: count }, (_, i) => `<canvas id="c${i}" aria-label="Canvas ${i + 1}" width="${size}" height="${size}"></canvas>`).join("")}
<script>
const contexts = [...document.querySelectorAll("canvas")].map((canvas) => canvas.getContext("2d"));
function frame(now) {
	const t = (now % 2000) / 2000;
	contexts.forEach((context, i) => {
		context.fillStyle = "#fff";
		context.fillRect(0, 0, ${size}, ${size});
		context.fillStyle = ["#e5484d", "#2563eb", "#22a06b"][i % 3];
		context.fillRect(20 + t * ${size - 80}, 40 + i * 30, 60, 60);
	});
	requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script></body></html>`;

/** Keeps the object URLs the page makes and lets go of, in `window.made` and `window.freed`. */
const TRACK_URLS = () => {
	window.made = [];
	window.freed = [];
	const make = URL.createObjectURL;
	const free = URL.revokeObjectURL;
	URL.createObjectURL = (object) => {
		const url = make.call(URL, object);
		window.made.push(url);
		return url;
	};
	URL.revokeObjectURL = (url) => {
		window.freed.push(url);
		free.call(URL, url);
	};
};

test("a recording's films are let go once they're done with: Claude's when its sheets are made, the person's when its review closes", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("films-freed", CANVASES(2, 260), { width: 1000, height: 700 }, { script: TRACK_URLS });
	const urls = () => page.evaluate(() => ({ made: [...window.made], freed: [...window.freed] }));

	// Claude's: a film's URL goes as soon as its sheet is made.
	const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 1.2 } });
	assert.equal(status, 200, JSON.stringify(data));
	assert.match(data.text, /a sheet of its frames/);
	const claudes = await urls();
	assert.equal(claudes.made.length, 2, "a film for each canvas");
	assert.deepEqual(claudes.freed, claudes.made, "both let go");

	// The person's: its review plays the films, so they stay while it's open, its sheets made meanwhile; closed, they go.
	await recordFromNow(page, 1_000);
	const persons = (await urls()).made.slice(claudes.made.length);
	assert.equal(persons.length, 2);
	const [kept] = await recordingsOf(board);
	await until(async () => (await call(`/api/recordings/${kept.id}`)).data.trace.films.every((film) => film.sheet), "the person's sheets at the hub", 15_000);
	await page.waitForTimeout(300);
	assert.deepEqual((await urls()).freed, claudes.freed, "the films the review plays are kept while it's open");
	await page.locator(".rec .close").click();
	await until(async () => {
		const { freed } = await urls();
		return persons.every((url) => freed.includes(url));
	}, "the person's films to be let go");
	await page.close();
});

/**
 * Paints noise over each sheet as it's made (a busy canvas's frames), so the sheets come out big; keeps the quality
 * each was asked for.
 */
const NOISY_SHEETS = () => {
	window.noisy = true;
	window.qualities = [];
	const toDataURL = HTMLCanvasElement.prototype.toDataURL;
	HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
		if (window.noisy && type === "image/jpeg" && this.width >= 1000) {
			window.qualities.push(quality);
			const context = this.getContext("2d");
			const noise = context.createImageData(this.width, this.height);
			for (let i = 0; i < noise.data.length; i += 1) noise.data[i] = (i & 3) === 3 ? 255 : Math.random() * 256;
			context.putImageData(noise, 0, 0);
		}
		return toDataURL.call(this, type, quality);
	};
};

test("Claude's recording of busy canvases keeps to what the hub takes, its sheets made smaller; one the hub won't take says why at once", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("busy", CANVASES(3, 300), { width: 1100, height: 700 }, { script: NOISY_SHEETS });
	const bodies = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && new URL(request.url()).pathname === "/api/recordings") bodies.push(request.postDataBuffer()?.length ?? 0);
	});
	// Five seconds: a sheet of each film three rows deep, together well past what the recording may come to.
	const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 5 } });
	assert.equal(status, 200, JSON.stringify(data));
	const qualities = await page.evaluate(() => window.qualities);
	assert.ok(qualities.some((quality) => quality < 0.86), `the sheets made again, smaller (${qualities.join(", ")})`);
	assert.ok(bodies[0] <= 3.5 * 1024 * 1024 + 4096, `the recording came to ${bodies[0]} bytes`);
	assert.match(data.text, /a sheet of its frames/);
	// A sheet left out to fit follows, beside the recording.
	await until(async () => (await call(`/api/recordings/${data.recording}`)).data.trace.films.every((film) => film.sheet), "every film's sheet at the hub", 15_000);

	// The hub won't take the next one: Claude hears why at once, not when its wait runs out.
	await page.evaluate(() => (window.noisy = false));
	await page.route(
		(url) => url.pathname === "/api/recordings",
		(route) =>
			route.request().method() === "POST"
				? route.fulfill({
						status: 413,
						contentType: "application/json",
						headers: { "access-control-allow-origin": "*" },
						body: JSON.stringify({ error: "The recording is too big to keep: its words come to 9.9 MB, and a recording keeps up to 4.0 MB." }),
					})
				: route.continue()
	);
	const started = Date.now();
	const refused = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 1 } });
	assert.equal(refused.status, 409, JSON.stringify(refused.data));
	assert.equal(refused.data.error, "The page couldn't send its recording: the recording is too big to keep: its words come to 9.9 MB, and a recording keeps up to 4.0 MB.");
	assert.ok(Date.now() - started < 12_000, `answered after ${Date.now() - started} ms`);
	await page.close();
});

test("'Clear history' asks first, and says the history is cleared only once the hub has cleared it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("history", `<!doctype html><title>History</title><body style="font:18px system-ui;padding:40px"><h1 id="a">Alpha</h1><h2 id="b">Beta</h2></body>`);
	for (const selector of ["#a", "#b"]) await boxElement(page, selector);
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.length === 2, "the marks to reach the hub");
	await page.evaluate(() => window.__contextpen.clearAll());
	const earlier = async () => (await call(`/api/boards/${board.id}/history`)).data.history.length;
	await until(async () => (await earlier()) === 2, "the cleared marks in the board's history");
	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray .earlier .toggle").click();
	await until(async () => (await page.locator(".tray li.past").count()) === 2, "the earlier marks listed");
	const wipe = page.locator(".tray .wipe", { hasText: "Clear history" });

	// Asked first: nothing goes yet, and No keeps it.
	await wipe.click();
	assert.equal(await page.locator(".tray .wipe-ask").textContent(), "Clear for good?YesNo");
	assert.equal(await earlier(), 2);
	await page.locator(".tray .wipe-ask .no").click();
	await wipe.waitFor();
	assert.equal(await earlier(), 2);

	// The hub out of reach: the page says the history is still there, and it is.
	const route = `${HUB}/api/boards/${board.id}/history/clear`;
	await page.route(route, (request) => request.abort());
	await wipe.click();
	await page.locator(".tray .wipe-ask .yes").click();
	await page.locator(".toast", { hasText: "Can't reach the ContextPen hub: the history is still there" }).waitFor();
	assert.equal(await page.locator(".tray li.past").count(), 2);
	assert.equal(await earlier(), 2);

	// Reached: cleared, and said so.
	await page.unroute(route);
	await wipe.click();
	await page.locator(".tray .wipe-ask .yes").click();
	await page.locator(".toast", { hasText: "History cleared" }).waitFor();
	assert.equal(await earlier(), 0);
	assert.equal(await page.locator(".tray li.past").count(), 0);
	await page.close();
});

test("Claude's lines one over another: the newest shows whole, and stays up as long as it needs", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("caption", `<!doctype html><title>Caption</title><body style="font:16px system-ui;padding:40px"><h1>Caption</h1></body>`);
	const caption = () =>
		page.evaluate(() => {
			const element = document.querySelector("contextpen-layer").shadowRoot.querySelector(".caption");
			return { said: element.querySelector(".said").textContent, up: element.classList.contains("on") };
		});
	const long = "This line is long, and it's still being typed out letter by letter when the next one comes along to take its place.";

	// A long line, then a short one straight after: the short one is what's left, not the end of the long one.
	await page.evaluate((long) => {
		window.__contextpen.say(long);
		setTimeout(() => window.__contextpen.say("Short and new."), 60);
	}, long);
	await page.waitForTimeout(2_000);
	assert.equal((await caption()).said, "Short and new.");

	// A short line, then a long one: the long one stays up past when the short one would have gone.
	await page.evaluate((long) => {
		window.__contextpen.say("Short first.");
		setTimeout(() => window.__contextpen.say(long), 60);
	}, long);
	await page.waitForTimeout(5_000);
	assert.deepEqual(await caption(), { said: long, up: true });
	await page.close();
});

/**
 * A recogniser in place of the browser's own, that fails as `window.speechError` says, after the next of
 * `window.speechDelays` (or at once).
 */
const FAILING_SPEECH = () => {
	window.speechDelays = [];
	window.SpeechRecognition = class {
		start() {
			setTimeout(() => {
				this.onerror?.({ error: window.speechError });
				this.onend?.();
			}, window.speechDelays.shift() ?? 30);
		}
		stop() {}
		abort() {}
	};
};

test("a note that couldn't be spoken says what went wrong, not that the browser can't", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("speech", `<!doctype html><title>Speech</title><body style="font:18px system-ui;padding:40px"><h1>Say something</h1></body>`, { width: 1000, height: 700 }, { script: FAILING_SPEECH });
	const mark = await boxElement(page, "h1");
	await page.evaluate((id) => window.__contextpen.editNote(id), mark.id);
	await page.locator(".ink-text.editing:focus").waitFor();
	await recordToasts(page);
	const heard = {};
	for (const error of ["no-speech", "audio-capture", "network", "not-allowed", "aborted"]) {
		const before = await page.evaluate(() => window.toasts.length);
		await page.evaluate((error) => (window.speechError = error), error);
		// ⌥ held a moment is speaking.
		await page.keyboard.down("Alt");
		await page.waitForTimeout(400);
		await page.keyboard.up("Alt");
		await until(async () => (await page.evaluate(() => window.toasts.length)) > before, `what went wrong (${error})`);
		heard[error] = await page.evaluate(() => window.toasts.at(-1));
	}
	assert.deepEqual(heard, {
		"no-speech": "Didn't hear anything: speak while you hold ⌥",
		"audio-capture": "No microphone could be used: check one is connected and not in use, then hold ⌥ again",
		network: "Couldn't reach the browser's speech service: check the connection, or type the note",
		"not-allowed": "The microphone isn't allowed on this page: allow it in the browser's site settings, then hold ⌥ again",
		aborted: "Listening stopped: hold ⌥ to speak again",
	});
	// The note box is still there to type in.
	assert.equal(await page.locator(".ink-text.editing").count(), 1);

	// ⌥ held again straight away: the newer recognition takes over, and the one before says nothing as it ends.
	const before = await page.evaluate(() => window.toasts.length);
	await page.evaluate(() => {
		window.speechError = "aborted";
		window.speechDelays = [1_500, 3_000];
	});
	for (let hold = 0; hold < 2; hold += 1) {
		await page.keyboard.down("Alt");
		await page.waitForTimeout(400);
		await page.keyboard.up("Alt");
	}
	await page.waitForTimeout(1_700);
	assert.equal(await page.locator(".ink-text.editing.listening").count(), 1, "the first has ended; the second still listens");
	assert.equal(await page.evaluate(() => window.toasts.length), before, "nothing said for the first");
	await until(async () => (await page.evaluate(() => window.toasts.length)) > before, "the second recognition's end");
	await page.waitForTimeout(300);
	assert.deepEqual(await page.evaluate((before) => window.toasts.slice(before), before), ["Listening stopped: hold ⌥ to speak again"]);
	await page.close();
});

/**
 * The dock as it stands: its box, Send's, the Pointer's, and each button's, scrolled clear of Send (where the dock
 * scrolls) and hit at its middle.
 */
const dockLayout = (page) =>
	page.evaluate(() => {
		const root = document.querySelector("contextpen-layer").shadowRoot;
		const dock = root.querySelector(".dock");
		const send = dock.querySelector(".send");
		const buttons = [...dock.querySelectorAll("button")]
			.filter((button) => button.getClientRects().length)
			.map((button) => {
				button.scrollIntoView({ inline: "nearest", block: "nearest" });
				const box = button.getBoundingClientRect();
				const hit = root.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
				return { name: button.getAttribute("aria-label") ?? button.textContent, width: box.width, left: box.left, right: box.right, reached: button === hit || button.contains(hit) };
			});
		dock.scrollLeft = 0;
		const dockBox = dock.getBoundingClientRect();
		const sendBox = send.getBoundingClientRect();
		const pointer = dock.querySelector('[data-tool="pointer"]').getBoundingClientRect();
		return {
			width: innerWidth,
			dock: { left: dockBox.left, right: dockBox.right },
			pointer: { x: pointer.left, y: pointer.top },
			send: send.hidden
				? null
				: {
						left: sendBox.left,
						right: sendBox.right,
						lines: send.querySelector(".words").getClientRects().length,
						onTop: root.elementFromPoint(sendBox.left + sendBox.width / 2, sendBox.top + sendBox.height / 2)?.closest(".send") === send,
						shadow: getComputedStyle(send).boxShadow,
					},
			buttons,
		};
	});

/** Nothing of the dock off the screen or squeezed, Send on one line and in sight, and every button within reach. */
const assertDockFits = (layout, what) => {
	const { width, dock, send, buttons } = layout;
	assert.ok(dock.left >= 7.5 && dock.right <= width - 7.5, `${what}: the dock within the window (${dock.left}–${dock.right} of ${width})`);
	assert.ok(send, `${what}: Send shows`);
	assert.equal(send.lines, 1, `${what}: Send on one line`);
	// Beside the dock, out of its flow, where the window has room; at the dock's end where it hasn't (a phone).
	if (width >= 640) assert.ok(send.left >= dock.right + 4, `${what}: Send beside the dock (${send.left} against ${dock.right})`);
	else assert.ok(send.left >= dock.left && send.right <= dock.right, `${what}: Send within the dock`);
	assert.ok(send.left >= 7.5 && send.right <= width - 7.5, `${what}: Send within the window (${send.left}–${send.right} of ${width})`);
	assert.ok(send.onTop, `${what}: Send on top, where it can be pressed`);
	for (const button of buttons) {
		assert.ok(button.reached, `${what}: ${button.name} can be reached`);
		assert.ok(button.width >= 31.5, `${what}: ${button.name} keeps its size (${button.width})`);
		assert.ok(button.left >= 0 && button.right <= width, `${what}: ${button.name} on the screen`);
	}
};

/** Whether the dock's Pointer is where it was, within a rounding. */
const samePlace = (a, b) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;

test("the dock fits the window at any width, and no tool moves as Send comes, counts and sends: nothing squeezed or off the screen, Send on one line and in sight", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const addOne = (page) =>
		page.evaluate(() => window.__contextpen.addMark({ kind: "box", reading: "boxed the logo", ink: { kind: "box", target: { quote: "Rhythmery Dance Studio" } } }, { edit: false }));
	for (const width of [1440, 1024, 800, 600, 390]) {
		const cwd = join(HOME, `demo-dock-${width}`);
		const { data: board } = await call("/api/boards", { target: "demo", cwd });
		const page = await browser.newPage({ viewport: { width, height: 800 } });
		await page.goto(board.open);
		await page.waitForFunction(() => window.__contextpen?.state.connected);
		const pointer = async () => (await dockLayout(page)).pointer;
		const still = await pointer();
		// Send comes with the first mark and counts to twelve: the Pointer, where a click by habit lands, stays put.
		await addOne(page);
		await page.locator(".dock .send", { hasText: "Send 1" }).waitFor();
		assert.ok(samePlace(await pointer(), still), `${width} px: no tool moves as Send comes`);
		for (let i = 1; i < 12; i += 1) await addOne(page);
		await page.locator(".dock .send", { hasText: "Send 12" }).waitFor();
		assert.ok(samePlace(await pointer(), still), `${width} px: no tool moves as Send counts`);
		assertDockFits(await dockLayout(page), `${width} px`);
		// Sending, with a session listening: Send says so, as wide as it was.
		await call("/api/inbox", { cwd });
		await page.locator(".dock .send:not(.away)").waitFor();
		await page.evaluate(() => window.__contextpen.send());
		await page.locator(".dock .send", { hasText: "Sending…" }).waitFor();
		assert.ok(samePlace(await pointer(), still), `${width} px: no tool moves while Send sends`);
		assertDockFits(await dockLayout(page), `${width} px, sending`);
		// Recording, the dock's widest: its timer shows too, and is as wide at 20 s as at 1 s.
		await page.evaluate(() => window.__contextpen.record({ seconds: 20 }));
		await page.locator(".dock .rec-time:not([hidden])").waitFor();
		assertDockFits(await dockLayout(page), `${width} px, recording`);
		const [early, late] = await page.evaluate(() => {
			const button = document.querySelector("contextpen-layer").shadowRoot.querySelector('.dock [data-action="record"]');
			const widthAt = (words) => {
				button.querySelector(".rec-time").textContent = words;
				return button.getBoundingClientRect().width;
			};
			return [widthAt("1 s"), widthAt("20 s")];
		});
		assert.equal(early, late, `${width} px: Record as wide at 20 s as at 1 s`);
		await page.close();
	}

	// On a dark page, what scrolls under Send fades into the dock's own dark.
	const { page } = await openPage("dock-dark", `<!doctype html><title>Night</title><body style="background:#111;color:#eee;font:18px system-ui;padding:40px"><h1>Night page</h1></body>`, { width: 390, height: 700 });
	await boxElement(page, "h1");
	await page.locator(".dock .send").waitFor();
	const dark = await dockLayout(page);
	assertDockFits(dark, "390 px, dark");
	assert.match(dark.send.shadow, /rgb\(37, 37, 39\)/);
	await page.close();
});

/** Two boxes on the screen overlap, by more than a hair. */
const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;

/** A box from the page's kit by a selector in its shadow root, as the screen has it; null when it doesn't show. */
const kitBox = (page, selector) =>
	page.evaluate((selector) => {
		const element = document.querySelector("contextpen-layer").shadowRoot.querySelector(selector);
		if (!element || !element.getClientRects().length) return null;
		const { left, top, right, bottom } = element.getBoundingClientRect();
		return { left, top, right, bottom };
	}, selector);

const HELD = `<!doctype html><html><head><title>Held</title><style>
body { font: 16px system-ui; margin: 0; min-height: 2000px; }
nav { display: flex; gap: 24px; padding: 40px; }
.shop { position: relative; font: inherit; }
.shop .menu { display: none; position: absolute; top: 28px; left: 0; padding: 8px 12px; background: #fff; border: 1px solid #ddd; }
.shop:hover .menu { display: block; }
.account { position: absolute; right: 4px; top: 2px; }
</style></head><body>
<nav><button class="shop" aria-label="Shop the whole summer collection of shoes, leotards, bags and all a dancer needs">Shop<span class="menu">Shoes</span></button></nav>
<a class="account" href="#">Account</a><main style="padding:40px"><h1>Welcome</h1></main></body></html>`;

test("a hover held says so above the dock in one line, clear of Claude's line and the list; letting go says so; a mark's words stay in the window", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("held", HELD, { width: 1000, height: 700 });
	await recordToasts(page);
	const shop = await page.locator(".shop").boundingBox();
	await page.mouse.move(shop.x + 8, shop.y + 8);
	await page.keyboard.press("f");
	await page.locator(".held-pill:not([hidden])").waitFor();
	const words = () =>
		page.evaluate(() => {
			const element = document.querySelector("contextpen-layer").shadowRoot.querySelector(".held-pill .words");
			return { lines: element.getClientRects().length, cut: element.scrollWidth > element.clientWidth };
		});
	/** Where the held pill is against the dock and the window, and whether the Pointer can still be pressed. */
	const placed = async (what) => {
		const pill = await kitBox(page, ".held-pill");
		const dock = await kitBox(page, ".dock");
		const width = page.viewportSize().width;
		assert.ok(pill.bottom <= dock.top - 4, `${what}: the pill is above the dock (${pill.bottom} against ${dock.top})`);
		assert.ok(pill.left >= 13.5 && pill.right <= width - 13.5, `${what}: the pill is in the window (${pill.left}–${pill.right} of ${width})`);
		const pointer = await page.evaluate(() => {
			const root = document.querySelector("contextpen-layer").shadowRoot;
			const button = root.querySelector('.dock [data-tool="pointer"]');
			const box = button.getBoundingClientRect();
			return button.contains(root.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
		});
		assert.ok(pointer, `${what}: the Pointer can be pressed`);
		return pill;
	};
	await placed("1000 px");
	assert.deepEqual(await words(), { lines: 1, cut: true }, "one line, cut short");

	// Claude says something long, and the list is open: both go above the pill, not under or over it.
	await page.evaluate(() => window.__contextpen.say("I'll make the summer collection's menu open on a click too, so it doesn't close as the pointer moves down to it."));
	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray.open").waitFor();
	await page.waitForTimeout(100);
	const pill = await placed("1000 px, with the caption and the list");
	for (const other of [".caption", ".tray"]) assert.ok(!overlaps(pill, await kitBox(page, other)), `${other} is clear of the pill`);

	// A phone: above the dock still, in the window, and the Pointer under it can be pressed.
	await page.locator('.dock [data-action="tray"]').click();
	await page.setViewportSize({ width: 390, height: 700 });
	await page.waitForTimeout(150);
	await placed("390 px");
	assert.equal((await words()).lines, 1, "still one line");

	// Let go: it says so, rather than a "Held" still showing; the caption comes back down.
	const captionHeld = await kitBox(page, ".caption");
	await page.mouse.move(200, 400);
	await page.keyboard.press("f");
	await page.locator(".held-pill").waitFor({ state: "hidden" });
	await page.locator(".toast", { hasText: "Let go of the hover" }).waitFor();
	assert.ok((await kitBox(page, ".caption")).bottom > captionHeld.bottom + 20, "the caption back down by the dock");

	// A mark's words at the window's top right corner: under its number, and in the window.
	await page.setViewportSize({ width: 1000, height: 700 });
	const mark = await boxElement(page, ".account");
	await page.evaluate((id) => window.__contextpen.menu(id), mark.id);
	const reading = await kitBox(page, ".reading-pill");
	const badge = await page.evaluate((id) => {
		const { left, top, right, bottom } = window.__contextpen.state.marks.get(id).badge.getBoundingClientRect();
		return { left, top, right, bottom };
	}, mark.id);
	assert.ok(reading.top >= badge.bottom, `the words go under the number when there's no room over it (${reading.top} against ${badge.bottom})`);
	assert.ok(reading.left >= 7.5 && reading.right <= 1000 - 7.5, `the words are in the window (${reading.left}–${reading.right})`);
	await page.close();
});

/** The note box being written, as the screen has it, with what it says beside it. */
const noteBox = (page) =>
	page.evaluate(() => {
		const element = document.querySelector("contextpen-layer").shadowRoot.querySelector(".ink-text.editing");
		if (!element) return null;
		const { left, top, right, bottom } = element.getBoundingClientRect();
		return { left, top, right, bottom, placeholder: element.dataset.placeholder, caption: element.dataset.caption ?? null, side: element.dataset.captionAt, fill: getComputedStyle(element).backgroundColor };
	});

/** A mark's number and its ink as the screen has them. */
const markBoxes = (page, id) =>
	page.evaluate((id) => {
		const entry = window.__contextpen.state.marks.get(id);
		const box = (element) => {
			const { left, top, right, bottom } = element.getBoundingClientRect();
			return { left, top, right, bottom };
		};
		return { badge: box(entry.badge), ink: box(entry.group) };
	}, id);

/** A drag with the mouse, as the person draws with a tool. */
const dragWith = async (page, tool, from, to) => {
	await page.locator(`.dock [data-tool="${tool}"]`).click();
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 10 });
	await page.mouse.up();
};

test("after a stroke, the note box says what the mark reads as instead of a pill over it: opaque, short, keys where there's a keyboard, and off the mark on a phone", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const html = `<!doctype html><title>Notes</title><body style="font:16px system-ui;margin:0;padding:40px">
		<h1>Studio timetable</h1><p>Classes start at six every evening.</p>
		<p><button id="book" style="font:inherit;padding:10px 18px">Book a place</button></p>
		<article id="card" style="padding:16px;border:1px solid #ccc;border-radius:12px">A card as wide as the page, with words all along it: shoes, water, a towel.</article>
		<p>Bring water, and shoes you can dance in.</p></body>`;
	const { page } = await openPage("note-box", html, { width: 1100, height: 800 });
	const book = await page.locator("#book").boundingBox();
	await dragWith(page, "box", { x: book.x - 10, y: book.y - 10 }, { x: book.x + book.width + 10, y: book.y + book.height + 10 });
	await page.locator(".ink-text.editing:focus").waitFor();
	const box = await noteBox(page);
	assert.equal(await page.locator(".reading-pill").count(), 0, "no reading pill over the note box");
	assert.equal(box.placeholder, "Add a note");
	assert.equal(box.caption, 'Boxed the button "Book a place"\nEnter keeps it · ⌫ erases the mark · hold ⌥ to speak');
	assert.equal(box.fill, "rgb(255, 255, 255)", "the box hides the page's words under it");
	const id = await page.evaluate(() => [...window.__contextpen.state.marks.keys()].at(-1));
	const mark = await markBoxes(page, id);
	assert.ok(!overlaps(box, mark.badge) && !overlaps(box, mark.ink), "the note box is off the mark");
	// Over the mark's number while the box is open: the box already says it.
	await page.mouse.move((mark.badge.left + mark.badge.right) / 2, (mark.badge.top + mark.badge.bottom) / 2);
	await page.waitForTimeout(150);
	assert.equal(await page.locator(".reading-pill").count(), 0, "no pill over the number either");
	// Typing: ⌫ now takes letters, not the mark, and the box stops saying otherwise.
	await page.keyboard.type("Bigger");
	assert.equal((await noteBox(page)).caption, 'Boxed the button "Book a place"\nEnter keeps it · hold ⌥ to speak');
	await page.keyboard.press("Enter");
	await page.close();

	// A phone: no keys to name, and the box goes where it doesn't cover what was marked.
	const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
	const phone = await context.newPage();
	const { data: board } = await call("/api/boards", { target: join(CWD, "note-box"), cwd: CWD });
	await phone.goto(board.open);
	await phone.waitForFunction(() => window.__contextpen?.state.connected);
	const card = await phone.locator("#card").boundingBox();
	await dragWith(phone, "box", { x: card.x - 6, y: card.y - 6 }, { x: card.x + card.width + 6, y: card.y + card.height + 6 });
	await phone.locator(".ink-text.editing:focus").waitFor();
	const small = await noteBox(phone);
	assert.equal(small.caption, 'Boxed the card "A card as wide as the page, with words all along it: shoes, water, a towel."');
	assert.ok(!overlaps(small, { left: card.x, top: card.y, right: card.x + card.width, bottom: card.y + card.height }), "the note box is off the card");
	assert.ok(small.left >= 7.5 && small.right <= 390 - 7.5, "and in the window");
	await context.close();

	// A note spoken: as with typing, ⌫ no longer erases the mark, and the box stops saying it would.
	const spoken = await openPage("note-spoken", html, { width: 1100, height: 800 }, {
		script: () => {
			window.SpeechRecognition = class {
				start() {
					setTimeout(() => this.onresult?.({ results: [[{ transcript: "make it bigger" }]] }), 30);
				}
				stop() {
					this.onend?.();
				}
				abort() {}
			};
		},
	});
	const button = await spoken.page.locator("#book").boundingBox();
	await dragWith(spoken.page, "box", { x: button.x - 10, y: button.y - 10 }, { x: button.x + button.width + 10, y: button.y + button.height + 10 });
	await spoken.page.locator(".ink-text.editing:focus").waitFor();
	await spoken.page.keyboard.down("Alt");
	await until(async () => (await noteBox(spoken.page))?.caption === 'Boxed the button "Book a place"\nEnter keeps it · hold ⌥ to speak', "the spoken words to change what the box says");
	await spoken.page.keyboard.up("Alt");
	await spoken.page.close();
});

test("notes by marks near one another don't land on each other's marks or notes; an arrow's note is by its tail", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const html = `<!doctype html><title>Near</title><body style="font:16px system-ui;margin:0;padding:60px">
		<h2 id="title" style="margin:0 0 160px 200px;width:max-content">Summer timetable</h2>
		<p><button id="one" style="font:inherit">Book</button> <button id="two" style="font:inherit;margin-left:24px">Share</button></p></body>`;
	const { page } = await openPage("near", html, { width: 1100, height: 800 });
	const one = await boxElement(page, "#one");
	const two = await boxElement(page, "#two");
	const write = async (id, words) => {
		await page.evaluate((id) => window.__contextpen.editNote(id), id);
		await page.locator(".ink-text.editing:focus").waitFor();
		const box = await noteBox(page);
		await page.keyboard.type(words);
		await page.keyboard.press("Enter");
		return box;
	};
	const first = await write(one.id, "Make it green");
	const second = await write(two.id, "Hide this one");
	const marks = [await markBoxes(page, one.id), await markBoxes(page, two.id)];
	assert.ok(!overlaps(first, second), "the two notes apart");
	for (const [index, note] of [first, second].entries()) {
		for (const [other, mark] of marks.entries()) {
			assert.ok(!overlaps(note, mark.badge), `note ${index + 1} is off mark ${other + 1}'s number`);
			assert.ok(!overlaps(note, mark.ink), `note ${index + 1} is off mark ${other + 1}'s ink`);
		}
	}

	// An arrow from the title down to the button: its note by where it starts, on the side away from where it points.
	const title = await page.locator("#title").boundingBox();
	const button = await page.locator("#one").boundingBox();
	const tail = { x: title.x + title.width - 20, y: title.y + title.height / 2 };
	const head = { x: button.x + button.width / 2, y: button.y + 2 };
	const arrow = await page.evaluate(({ tail, head }) => window.__contextpen.stroke([{ x: tail.x + scrollX, y: tail.y + scrollY }, { x: head.x + scrollX, y: head.y + scrollY }], "arrow").id, { tail, head });
	const note = await write(arrow, "Shorter title");
	const middle = { x: (note.left + note.right) / 2, y: (note.top + note.bottom) / 2 };
	const nearest = { x: Math.max(note.left, Math.min(tail.x, note.right)), y: Math.max(note.top, Math.min(tail.y, note.bottom)) };
	assert.ok(Math.hypot(nearest.x - tail.x, nearest.y - tail.y) <= 40, `the note is by the tail (${JSON.stringify(note)} against ${JSON.stringify(tail)})`);
	assert.ok((middle.x - tail.x) * (head.x - tail.x) + (middle.y - tail.y) * (head.y - tail.y) < 0, "on the side away from the head");
	await page.close();
});

/** The tray's header line, its footer's buttons, and whether each button is one line inside the tray. */
const trayState = (page) =>
	page.evaluate(() => {
		const tray = document.querySelector("contextpen-layer").shadowRoot.querySelector(".tray");
		const box = tray.getBoundingClientRect();
		const buttons = [...tray.querySelectorAll("footer button")].map((button) => {
			const rect = button.getBoundingClientRect();
			return { label: button.textContent, lines: button.getClientRects().length, inside: rect.left >= box.left && rect.right <= box.right };
		});
		return { says: tray.querySelector("header span").textContent, buttons, earlier: Boolean(tray.querySelector(".earlier")) };
	});

test("the marks list offers only what applies, its buttons whole in the list, and says what's true when nothing waits", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage(
		"listing",
		`<!doctype html><title>Listing</title><body style="font:18px system-ui;padding:40px"><h1 id="a">Alpha</h1><h2 id="b">Beta</h2><h3 id="c">Gamma</h3></body>`
	);
	const labels = async () => (await trayState(page)).buttons.map((button) => button.label);
	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray.open").waitFor();
	// Nothing on the page: nothing to clear, copy or look back at.
	assert.deepEqual(await trayState(page), { says: "Draw on the page and they show up here", buttons: [], earlier: false });

	await boxElement(page, "#a");
	await boxElement(page, "#b");
	await until(async () => (await labels()).length === 2, "the list to catch up");
	assert.deepEqual(await labels(), ["Copy as Markdown", "Clear all"], "only the person's marks: no Clear mine or Clear Claude's");
	// A page with scripts of its own: Send is a click (the hub's frame), so no key is named for it.
	assert.equal((await trayState(page)).says, "2 waiting: Send, or they go with your next message");

	const { data: drawn } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "Gamma" } });
	assert.equal(drawn.ok, true, JSON.stringify(drawn));
	await until(async () => (await labels()).length === 4, "Claude's mark in the list");
	assert.deepEqual(await labels(), ["Copy as Markdown", "Clear mine", "Clear Claude's", "Clear all"]);

	// Claude has the person's marks, then resolves them: nothing waits, and the list says so.
	await until(async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks.length === 3, "the marks at the hub");
	await call("/api/marks/take", { board: board.id });
	await until(async () => (await trayState(page)).says === "Nothing waiting: Claude has your marks", "the list to say Claude has them");
	await call("/api/clear", { board: board.id, marks: [1, 2], answer: "Done" });
	await until(async () => (await trayState(page)).says === "Nothing waiting: Claude has resolved your marks", "the list to say they're resolved");
	// Five buttons: they wrap as whole buttons, each on one line and inside the list.
	const five = await trayState(page);
	assert.deepEqual(five.buttons.map((button) => button.label), ["Copy as Markdown", "Clear resolved (2)", "Clear mine", "Clear Claude's", "Clear all"]);
	for (const button of five.buttons) assert.ok(button.lines === 1 && button.inside, `${button.label}: one line, inside the list`);

	// Only resolved marks of the person's: Clear resolved does what Clear all would, so it's the one there.
	await page.locator(".tray footer button", { hasText: "Clear Claude's" }).click();
	await until(async () => (await labels()).length === 2, "Claude's mark to go");
	assert.deepEqual(await labels(), ["Copy as Markdown", "Clear resolved (2)"]);

	// Only Claude's marks: the list says so, and there's no Copy (it copies the person's).
	await page.locator(".tray footer button", { hasText: "Clear resolved (2)" }).click();
	await until(async () => (await labels()).length === 0, "the list to empty");
	await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "Beta" } });
	await until(async () => (await labels()).length === 1, "Claude's new mark");
	assert.deepEqual(await trayState(page), { says: "Claude's marks: draw on the page to add yours", buttons: [{ label: "Clear all", lines: 1, inside: true }], earlier: true });
	await page.close();
});

test("the drop overlay shows only where a drop opens the file, and goes however the drag ends", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"dropping",
		`<!doctype html><title>Dropping</title><body style="font:16px system-ui;padding:40px">
		<p id="words">Words to drag a file over.</p>
		<div id="zone" style="width:300px;height:120px;border:2px dashed #999">The page's own dropzone</div>
		<p><input id="field" type="file"></p>
		<script>
			const zone = document.getElementById("zone");
			zone.addEventListener("dragover", (event) => event.preventDefault());
			zone.addEventListener("drop", (event) => {
				event.preventDefault();
				window.dropped = event.dataTransfer.files[0]?.name;
			});
		</script></body>`
	);
	/** A drag event carrying a file at an element (or at a point), as the browser sends it. */
	const drag = (type, selector, at = null) =>
		page.evaluate(
			({ type, selector, at }) => {
				if (!window.dragged) {
					window.dragged = new DataTransfer();
					window.dragged.items.add(new File(["picture"], "clip.png", { type: "image/png" }));
				}
				const target = document.querySelector(selector);
				const box = target.getBoundingClientRect();
				const where = at ?? { x: box.left + 10, y: box.top + 10 };
				target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: window.dragged, clientX: where.x, clientY: where.y }));
			},
			{ type, selector, at }
		);
	const shown = () => page.evaluate(() => document.querySelector("contextpen-layer").shadowRoot.querySelector(".drop").classList.contains("on"));

	await drag("dragenter", "#words");
	await drag("dragover", "#words");
	assert.equal(await shown(), true, "over the page's words, a drop opens the file");
	await drag("dragenter", "#zone");
	await drag("dragleave", "#words");
	await drag("dragover", "#zone");
	assert.equal(await shown(), false, "not over the page's own dropzone");
	await drag("dragenter", "#words");
	await drag("dragleave", "#zone");
	await drag("dragover", "#words");
	assert.equal(await shown(), true, "back over the rest of the page");
	await drag("dragover", "#field");
	assert.equal(await shown(), false, "not over a file field");
	// Dropped on the page's own dropzone: the page has the file, and the overlay is gone with the drag.
	await drag("dragover", "#zone");
	await drag("drop", "#zone");
	assert.equal(await page.evaluate(() => window.dropped), "clip.png");
	assert.equal(await shown(), false);
	await drag("dragenter", "#words");
	await drag("dragover", "#words");
	assert.equal(await shown(), true, "a new drag shows it again");

	// The drag leaves the window, the window loses the focus, or the drag just stops coming: each ends it.
	await drag("dragleave", "#words", { x: -1, y: 300 });
	assert.equal(await shown(), false, "gone from the window");
	await drag("dragenter", "#words");
	await drag("dragover", "#words");
	await page.evaluate(() => window.dispatchEvent(new Event("blur")));
	assert.equal(await shown(), false, "the window lost the focus");
	await drag("dragenter", "#words");
	await drag("dragover", "#words");
	assert.equal(await shown(), true);
	await until(async () => !(await shown()), "a drag that stopped coming to end", 2_000);
	await page.close();
});

test("marks keep up with a page that keeps growing, not only once it stops", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"growing",
		`<!doctype html><title>Feed</title><body style="font:16px system-ui;margin:0;padding:40px"><div id="feed"></div><button id="more" style="font:inherit">Load more</button></body>`
	);
	const mark = await boxElement(page, "#more");
	const where = () =>
		page.evaluate((id) => {
			const badge = window.__contextpen.state.marks.get(id).badge.getBoundingClientRect();
			const button = document.querySelector("#more").getBoundingClientRect();
			return { badge: badge.top + scrollY, button: button.top + scrollY };
		}, mark.id);
	const start = await where();
	// A line above the button every 40 ms for two and a half seconds, as a feed streams in.
	await page.evaluate(() => {
		let lines = 0;
		const grow = setInterval(() => {
			document.querySelector("#feed").insertAdjacentHTML("beforeend", "<p style='margin:0;height:20px'>One more</p>");
			lines += 1;
			if (lines >= 60) clearInterval(grow);
		}, 40);
	});
	await page.waitForTimeout(1_400);
	const growing = await where();
	const moved = growing.button - start.button;
	const followed = growing.badge - start.badge;
	assert.ok(moved > 400, `the page grew (${moved} px)`);
	assert.ok(followed >= moved * 0.5, `the mark came along while the page grew (${followed} of ${moved} px)`);
	// Once it's done, exactly with it.
	await page.waitForTimeout(1_600);
	const done = await where();
	assert.ok(Math.abs(done.badge - done.button - (start.badge - start.button)) < 1, "where it was against the button");
	await page.close();
});

/** An arrow drawn as the person draws one with the tool, from `tail` to `head` on the screen; answers its mark. */
const arrowOn = (page, tail, head) =>
	page.evaluate(({ tail, head }) => {
		const mark = window.__contextpen.stroke(
			[
				{ x: tail.x + scrollX, y: tail.y + scrollY },
				{ x: head.x + scrollX, y: head.y + scrollY },
			],
			"arrow"
		);
		return mark && { id: mark.id, reading: mark.reading, context: mark.context, targets: mark.targets };
	}, { tail, head });

test("an arrow that stops just short of a button points at the button, not what it's in; one thing at both ends is pointed at; what it'll name is outlined as it's drawn; a tail beside a heading isn't from it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "demo-aim") });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);
	const button = await page.locator(".hero .btn-trial").boundingBox();
	// Coming in from the page's margin at 45°, its head 3, 6 and 10 px short of the button, in the hero's padding: it
	// points at the button, not at the hero, nor from the hero to its own button.
	for (const short of [3, 6, 10]) {
		const head = { x: button.x - short, y: button.y + button.height / 2 };
		const mark = await arrowOn(page, { x: head.x - 70, y: head.y - 70 }, head);
		assert.equal(mark.reading, 'pointed at the button "Book a free trial"', `${short} px short`);
		assert.equal(mark.targets.at(-1).label, "Book a free trial", `${short} px short: the button is what it points at`);
	}
	// From a thing of its own (the heading) to just short of the button: from the one to the other.
	const heading = await page.locator(".hero h1").boundingBox();
	const between = await arrowOn(page, { x: heading.x + 40, y: heading.y + heading.height / 2 }, { x: button.x + button.width / 2, y: button.y - 5 });
	assert.match(between.reading, /^drew an arrow from the heading "Find your rhythm by the water\." to the button "Book a free trial"$/);
	// Both ends on the button: it points at the button.
	const across = await arrowOn(page, { x: button.x + 10, y: button.y + button.height / 2 }, { x: button.x + button.width - 10, y: button.y + button.height / 2 });
	assert.equal(across.reading, 'pointed at the button "Book a free trial"');

	// Drawn with the tool: while the head is short of the button, the button is outlined; letting go, the outline goes.
	await page.keyboard.press("a");
	const head = { x: button.x - 6, y: button.y + button.height / 2 };
	await page.mouse.move(head.x - 90, head.y - 90);
	await page.mouse.down();
	await page.mouse.move(head.x, head.y, { steps: 12 });
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const outline = await kitBox(page, ".hover");
	assert.ok(outline, "something is outlined as the arrow is drawn");
	assert.ok(Math.abs(outline.left - (button.x - 3)) < 2 && Math.abs(outline.right - (button.x + button.width + 3)) < 2, `the button is outlined (${JSON.stringify(outline)})`);
	await page.mouse.up();
	assert.equal(await kitBox(page, ".hover"), null, "no outline once the arrow is drawn");
	await page.keyboard.press("Escape");
	await until(async () => /pointed at the button "Book a free trial" \[e\d+\]/.test(await marksText(board)), "the drawn arrow to reach the hub");
	await page.close();

	// Two ends on different things that read the same: one thing pointed at, not "from it to it".
	const same = await openPage("same", `<!doctype html><title>Same</title><body style="margin:0;font:16px system-ui"><div id="outer" style="padding:40px;width:400px"><div id="inner" style="padding:40px">Same words</div></div></body>`);
	const outer = await same.page.locator("#outer").boundingBox();
	const inner = await same.page.locator("#inner").boundingBox();
	const twice = await arrowOn(same.page, { x: outer.x + 10, y: outer.y + 10 }, { x: inner.x + 10, y: inner.y + 10 });
	assert.equal(twice.reading, 'pointed at the element "Same words"');
	await same.page.close();

	// A tail in the space a little way beside a heading isn't from the heading: the arrow points at the button. One
	// started just off the heading's edge, on its way out, is from it.
	const beside = await openPage(
		"beside",
		`<!doctype html><title>Beside</title><body style="margin:0;font:16px system-ui"><section style="padding:40px;width:640px">
		<h2 id="plans" style="margin:0;width:max-content">Plans</h2><p style="margin:120px 0 0 300px"><button id="choose" style="font:inherit">Choose</button></p></section></body>`
	);
	const plans = await beside.page.locator("#plans").boundingBox();
	const choose = await beside.page.locator("#choose").boundingBox();
	const onChoose = { x: choose.x + choose.width / 2, y: choose.y + choose.height / 2 };
	const loose = await arrowOn(beside.page, { x: plans.x + plans.width + 16, y: plans.y + plans.height / 2 }, onChoose);
	assert.equal(loose.reading, 'pointed at the button "Choose"');
	const off = await arrowOn(beside.page, { x: plans.x + plans.width + 3, y: plans.y + plans.height / 2 }, onChoose);
	assert.equal(off.reading, 'drew an arrow from the heading "Plans" to the button "Choose"');
	await beside.page.close();
});

const PICTURES = `<!doctype html><title>Pictures</title><body style="margin:0;padding:40px;font:16px system-ui">
	<img id="photo" src="beach.svg" width="400" height="300" alt="Beach at dusk" style="display:block">
	<p><button id="play" style="font:inherit;padding:6px 10px"><svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="#333"/></svg></button></p>
	<svg id="bay" width="300" height="200" viewBox="0 0 300 200" role="img" aria-label="A map of the bay" style="display:block"><rect width="300" height="200" fill="#ffd6a5"/><circle cx="240" cy="50" r="30" fill="#e76f51"/></svg>
	</body>`;
const BEACH = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="#7fc1d3"/><rect x="20" y="20" width="100" height="80" fill="#e5484d"/></svg>`;

/** A loop round part of an element, from 0 to 1 of it each way, in page points. */
const ringPart = (page, selector, [x0, y0, x1, y1]) =>
	page.evaluate(
		({ selector, part }) => {
			const rect = document.querySelector(selector).getBoundingClientRect();
			const [x0, y0, x1, y1] = part;
			const cx = rect.left + scrollX + (rect.width * (x0 + x1)) / 2;
			const cy = rect.top + scrollY + (rect.height * (y0 + y1)) / 2;
			const rx = (rect.width * (x1 - x0)) / 2;
			const ry = (rect.height * (y1 - y0)) / 2;
			return Array.from({ length: 48 }, (_, i) => ({ x: cx + rx * Math.cos((i / 47) * Math.PI * 2.1), y: cy + ry * Math.sin((i / 47) * Math.PI * 2.1) }));
		},
		{ selector, part: [x0, y0, x1, y1] }
	);

test("a loop or a box over part of a picture says which part, keeps it for Claude to draw on and to look at; an icon in a button is still the button", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	mkdirSync(join(CWD, "pictures"), { recursive: true });
	writeFileSync(join(CWD, "pictures", "beach.svg"), BEACH);
	const { page, board } = await openPage("pictures", PICTURES);
	await page.waitForFunction(() => document.querySelector("#photo").complete && document.querySelector("#photo").naturalWidth > 0);
	const stroke = (points, tool = "pen") => page.evaluate(({ points, tool }) => {
		const mark = window.__contextpen.stroke(points, tool);
		return { id: mark.id, reading: mark.reading, context: mark.context, targets: mark.targets };
	}, { points, tool });

	// A loop round the red block at the image's top left: that part of it, and where, in numbers.
	const loop = await stroke(await ringPart(page, "#photo", [0.02, 0.03, 0.34, 0.37]));
	assert.equal(loop.reading, 'circled the top left of the image "Beach at dusk"');
	assert.match(loop.context, /^circled the top left of the image "Beach at dusk" \[e\d+\] \(x \d%–3\d%, y \d%–3\d% of it\)$/);
	const region = loop.targets[0].region;
	assert.ok(region && region.x < 0.03 && region.width > 0.3 && region.width < 0.4 && region.height > 0.3 && region.height < 0.4, JSON.stringify(region));
	// A picture of it with the stroke on it, for Claude to look at.
	await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.id === loop.id && mark.frame), "the picture of the marked part");
	assert.match(await marksText(board), /circled the top left of the image "Beach at dusk"[^\n]*\n(\s+[^\n]*\n)*?\s+frame: /);

	// Claude drawing on the mark goes round that part, not the whole picture.
	const n = await settledNumber(page, board, loop.id);
	const { data } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: `#${n}` } });
	assert.equal(data.ok, true, JSON.stringify(data));
	const drawn = await page.evaluate((id) => window.__contextpen.state.marks.get(id).drawnBox, data.mark.id);
	assert.ok(drawn.width < 400 * 0.5 && drawn.height < 300 * 0.5, `round the part (${Math.round(drawn.width)}×${Math.round(drawn.height)}), not the picture`);

	// A box over part of an SVG drawing on the page: its sun, at the top right.
	const sun = await page.evaluate(() => {
		const rect = document.querySelector("#bay").getBoundingClientRect();
		return [
			{ x: rect.left + scrollX + 200, y: rect.top + scrollY + 10 },
			{ x: rect.left + scrollX + 280, y: rect.top + scrollY + 90 },
		];
	});
	const boxed = await stroke(sun, "box");
	assert.equal(boxed.reading, 'boxed the top right of the image "A map of the bay"');

	// An icon inside a button is part of the button, as before.
	const icon = await stroke(await ringPart(page, "#play svg", [0.3, -0.3, 1.5, 1.3]));
	assert.match(icon.reading, /part of the button/);
	await page.close();
});

const PANEL = `<!doctype html><title>Panel</title><body style="margin:0;font:16px system-ui">
	<header style="position:fixed;top:0;left:0;right:0;height:80px;background:#1d1d1f;color:#fff;z-index:10">Header</header>
	<div id="panel" style="position:absolute;top:80px;left:0;width:600px;height:300px;overflow:auto">
		<div style="height:150px"></div>
		<p id="two" style="margin:0 0 0 40px;height:40px;width:200px">Item number 2</p>
		<div style="height:1200px"></div>
	</div>
	<div id="card" style="position:absolute;top:120px;left:700px;width:240px;padding:16px;border-radius:12px;overflow:hidden;background:#eef2ff">
		<h2 id="card-title" style="margin:0;font-size:20px;width:max-content">Summer timetable</h2><p>Now with more classes.</p>
	</div></body>`;

/** How a mark shows: its ink drawn or not, its number shown, and whether its ink is cut by a clip, with the clip's box. */
const inkState = (page, id) =>
	page.evaluate((id) => {
		const entry = window.__contextpen.state.marks.get(id);
		const clip = entry.group.getAttribute("clip-path");
		const rect = clip ? document.querySelector(clip.slice(4, -1).replace(/^"|"$/g, "")).firstChild : null;
		const shift = entry.shift ?? { x: 0, y: 0 };
		return {
			drawn: entry.group.style.display !== "none",
			numbered: entry.badge.style.visibility !== "hidden",
			clip: rect ? { top: Number(rect.getAttribute("y")) + shift.y - scrollY, left: Number(rect.getAttribute("x")) + shift.x - scrollX } : null,
		};
	}, id);
/** Whether the ink of a person's box, picked up, can be taken by its edge at a point on the screen: it shows there. */
const gripAt = (page, point) => page.evaluate(({ x, y }) => document.elementsFromPoint(x, y).some((element) => element.classList?.contains("grip")), point);

test("ink is kept to the box its target scrolls in: cut where the box cuts its target, gone with its number while the target is out of sight, as drawn when it shows whole", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("panel", PANEL, { width: 1100, height: 700 });
	const mark = await boxElement(page, "#two");
	const panel = await page.locator("#panel").boundingBox();
	const scrollPanel = async (top) => {
		await page.evaluate((top) => (document.querySelector("#panel").scrollTop = top), top);
		await page.waitForTimeout(150);
	};
	assert.deepEqual(await inkState(page, mark.id), { drawn: true, numbered: true, clip: null });

	// Half out of the panel's top, under the header: the ink is cut at the panel's edge, not drawn on the header.
	await scrollPanel(170);
	const half = await inkState(page, mark.id);
	assert.equal(half.drawn, true);
	assert.ok(half.clip && Math.abs(half.clip.top - panel.y) < 1, `cut at the panel's top (${JSON.stringify(half)})`);
	assert.equal(half.numbered, false, "its number, cut off with the item's top, doesn't show over the header");
	const item = await page.locator("#two").boundingBox();
	assert.equal(await gripAt(page, { x: item.x - 6, y: panel.y + 10 }), true, "the box's edge shows inside the panel");
	assert.equal(await gripAt(page, { x: item.x + 40, y: item.y - 6 }), false, "its top edge, over the header, doesn't");

	// Out of the panel altogether: the ink and its number go, and come back with it.
	await scrollPanel(300);
	assert.deepEqual(await inkState(page, mark.id), { drawn: false, numbered: false, clip: null });
	await scrollPanel(0);
	assert.deepEqual(await inkState(page, mark.id), { drawn: true, numbered: true, clip: null });

	// Claude's circle on the item goes and comes back with it too.
	const { data } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: { quote: "Item number 2" } } });
	assert.equal(data.ok, true, JSON.stringify(data));
	await scrollPanel(300);
	assert.equal((await inkState(page, data.mark.id)).drawn, false);
	await scrollPanel(0);
	assert.equal((await inkState(page, data.mark.id)).drawn, true);

	// Its target whole in the panel, a loop drawn on past the panel's top is kept as drawn: ink is cut only where the
	// panel cuts what it's on.
	await scrollPanel(140);
	const past = await page.evaluate((points) => window.__contextpen.stroke(points, "pen").id, await ringRound(page, "#two", 24));
	assert.ok((await page.evaluate((id) => window.__contextpen.state.marks.get(id).group.getBoundingClientRect().top, past)) < panel.y, "the loop runs on past the panel's top");
	assert.deepEqual(await inkState(page, past), { drawn: true, numbered: true, clip: null });
	await scrollPanel(0);

	// A loop drawn past the edge of a rounded card that only hides what overflows it: kept as drawn.
	const loop = await page.evaluate((points) => window.__contextpen.stroke(points, "pen").id, await ringRound(page, "#card-title", 40));
	assert.deepEqual(await inkState(page, loop), { drawn: true, numbered: true, clip: null });
	await page.close();
});

test("a page keeps the keys it claims: the kit neither acts on them nor stops them, lists its own above the kit's, leaves out what it took, and keeps Esc", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"claims",
		`<!doctype html><title>Claims</title><body style="font:16px system-ui;padding:40px"><button id="go" style="font:inherit">Go</button>
		<script>window.heard = []; addEventListener("keydown", (event) => heard.push(event.key + (event.defaultPrevented ? "!" : "")));</script></body>`
	);
	await boxElement(page, "#go");
	await page.keyboard.press("Escape");
	await page.evaluate(() => {
		window.__contextpen.claimKeys(["f", "g"]);
		window.__contextpen.claimKeys((event) => event.key === "x" && window.wantX === true);
		window.__contextpen.claimKeys(() => window.all === true);
	});
	const go = await page.locator("#go").boundingBox();
	await page.mouse.move(go.x + 5, go.y + 5);
	await page.keyboard.press("f");
	await page.keyboard.press("g");
	assert.equal(await page.locator(".held-pill").isHidden(), true, "F held nothing");
	await page.evaluate(() => (window.wantX = true));
	await page.keyboard.press("x");
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 1, "X, claimed for now, cleared nothing");
	assert.deepEqual(await page.evaluate(() => window.heard.slice(-3)), ["f", "g", "x"], "the page heard them, not prevented");
	await page.evaluate(() => (window.wantX = false));
	await page.keyboard.press("x");
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 0, "unclaimed, X is the kit's again");
	assert.equal(await page.evaluate(() => window.heard.filter((key) => key.startsWith("x")).length), 1, "and the page didn't hear that one");
	// A chord of the page's own (an editor's ⌘Z), kept by a test: the kit's undo waits; let go, ⌘Z is the kit's again.
	const undoKey = process.platform === "darwin" ? "Meta+z" : "Control+z";
	await page.evaluate(() => window.__contextpen.claimKeys((event) => (event.metaKey || event.ctrlKey) && event.key === "z" && window.ownUndo === true));
	await page.evaluate(() => (window.ownUndo = true));
	await page.keyboard.press(undoKey);
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 0, "the page's own ⌘Z put nothing back");
	assert.equal(await page.evaluate(() => window.heard.at(-1)), "z", "the page had it, not prevented");
	await page.evaluate(() => (window.ownUndo = false));
	await page.keyboard.press(undoKey);
	await until(async () => (await page.evaluate(() => window.__contextpen.state.marks.size)) === 1, "the kit's ⌘Z to put the mark back");
	// A page that claims every key still leaves Esc to the kit: it puts the tool down.
	await page.locator('.dock [data-tool="pen"]').click();
	await page.evaluate(() => (window.all = true));
	await page.keyboard.press("Escape");
	assert.equal(await page.evaluate(() => window.__contextpen.state.tool), "pointer");
	await page.evaluate(() => (window.all = false));

	// The keys card: the page's own keys above the kit's, its keys as keys and its words as words; F isn't the kit's here.
	await page.evaluate(() =>
		window.__contextpen.addKeys("The game", [
			["<kbd>F</kbd>", "Fire"],
			["drag", "Aim"],
			["<img src=x onerror=window.pwned=1>", "Words, not markup"],
		])
	);
	await page.keyboard.press("?");
	const card = await page.evaluate(() => {
		const keys = document.querySelector("contextpen-layer").shadowRoot.querySelector(".keys");
		const shown = (element) => Boolean(element) && element.getClientRects().length > 0;
		const rowOf = (key) => keys.querySelector(`dl.marking kbd[data-key="${key}"]`).closest("dt");
		return {
			open: !keys.hidden,
			titles: [...keys.querySelectorAll("h3")].filter(shown).map((heading) => heading.textContent),
			gameKeys: [...keys.querySelectorAll(".group:not([hidden]) dt kbd")].map((key) => key.textContent),
			images: keys.querySelectorAll("img").length,
			fRow: shown(rowOf("f")),
			vRow: shown(rowOf("v")),
			text: keys.textContent,
		};
	});
	assert.equal(card.open, true);
	assert.deepEqual(card.titles, ["The game", "Marking up"]);
	assert.deepEqual(card.gameKeys, ["F"]);
	assert.equal(card.images, 0);
	assert.equal(await page.evaluate(() => window.pwned), undefined);
	assert.match(card.text, /<img src=x onerror=window\.pwned=1>Words, not markup/);
	assert.equal(card.fRow, false, "the kit's F row goes on a page that keeps F");
	assert.equal(card.vRow, true);
	// The hover hold's pill offers its button, not F.
	await page.keyboard.press("Escape");
	await page.evaluate(() => window.__contextpen.hold(document.querySelector("#go")));
	await page.locator(".held-pill:not([hidden])").waitFor();
	assert.equal(await page.locator(".held-pill button").textContent(), "Let go");
	await page.close();
});

test("Esc closes the review once the kit has nothing else to put away, after what's chosen in it; the keys card lists the review's keys while it's open", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"review-keys",
		`<!doctype html><title>Spin</title><style>@keyframes turn { to { transform: rotate(360deg); } } .spin { width: 40px; height: 40px; background: #e5484d; animation: turn 1s linear infinite; }</style>
		<body style="font:16px system-ui;padding:40px"><h1>Spin</h1><div class="spin"></div></body>`,
		{ width: 1200, height: 800 }
	);
	await recordFromNow(page, 700);
	const review = page.locator(".rec");
	const tool = () => page.evaluate(() => window.__contextpen.state.tool);
	const keysText = async () => ((await page.locator("section.keys").isVisible()) ? await page.locator("section.keys").innerText() : null);

	// The keys card while the review is open: its keys, under their name. Esc puts the card away first.
	await page.keyboard.press("?");
	assert.match(await keysText(), /Reviewing a recording.*Play or pause it.*Back or on a frame \(Shift: 100 ms\).*To its start or its end.*Let go of what's chosen, then close it.*Marking up/s);
	await page.keyboard.press("Escape");
	assert.equal(await keysText(), null);
	assert.equal(await review.count(), 1, "the review is still open");

	// A tool in hand goes first.
	await page.keyboard.press("p");
	assert.equal(await tool(), "pen");
	await page.keyboard.press("Escape");
	assert.equal(await tool(), "pointer");
	assert.equal(await review.count(), 1, "the review is still open");

	// An animation chosen in it (the comment box takes the keyboard): Esc lets go of it, then closes the review.
	await page.locator(".rec .lanes .clip[data-index]").first().click();
	await until(async () => !/^Select a stretch/.test((await page.locator(".rec .what").textContent()) ?? ""), "the animation to be chosen");
	await page.keyboard.press("Escape");
	await until(async () => /^Select a stretch/.test((await page.locator(".rec .what").textContent()) ?? ""), "the choice to go");
	assert.equal(await review.count(), 1, "the review is still open");
	await page.keyboard.press("Escape");
	await review.waitFor({ state: "detached" });

	// Closed, the card no longer lists the review's keys.
	await page.keyboard.press("?");
	assert.doesNotMatch(await keysText(), /Reviewing a recording/);
	await page.close();
});

test("a miss offers only what shares its words; the outline says what it leaves out, and a long one is cut in its lists, still ending with what's in view", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const words = "The studio opens early on weekdays and late on Fridays, with classes for every age and level. ".repeat(20);
	const { page } = await openPage(
		"outline-long",
		`<!doctype html><title>Long</title><body style="font:14px system-ui;padding:20px;margin:0">
		<button type="button">Book a class</button><button type="button">Pricing</button><button type="button">Contact us</button>
		${Array.from({ length: 67 }, (_, i) => `<button type="button">Extra ${i + 1}</button>`).join("")}
		${Array.from({ length: 25 }, (_, i) => `<h2 style="font-size:14px;margin:2px 0">Section ${i + 1}</h2>`).join("")}
		${Array.from({ length: 35 }, (_, i) => `<img alt="Picture ${i + 1}" width="20" height="20" style="background:#ddd">`).join("")}
		<p>${words}</p></body>`,
		{ width: 1200, height: 800 }
	);
	// A miss: the close matches are what share its words, and there are none when nothing does.
	const near = await page.evaluate(() => window.__contextpen.draw({ kind: "circle", target: { text: "Book a seminar" } }));
	assert.equal(near.ok, false);
	assert.match(near.hint, /the button "Book a class" \[e\d+\]/);
	assert.doesNotMatch(near.hint, /Pricing|Contact|Extra|Section|Picture/);
	const far = await page.evaluate(() => window.__contextpen.draw({ kind: "circle", target: { text: "Zebra quilting" } }));
	assert.equal(far.ok, false);
	assert.ok(!far.hint, `no close matches for words nothing has (${far.hint})`);

	// Lists cut short say how many more there are, and the words in view say they're cut short.
	const outline = await page.evaluate(() => window.__contextpen.outline());
	assert.match(outline, /^Headings: .*h2 "Section 20" \(\+5 more, not listed: draw on one by its words\)$/m);
	assert.match(outline, /^- \[e\d+\] button "Extra 57"\n- \(\+10 more, not listed: draw on one by its words\)\nCards, pictures and tables:$/m);
	assert.match(outline, /^- \[e\d+\] image "Picture 30"\n- \(\+5 more, not listed: draw on one by its words\)$/m);
	assert.match(outline, /^In view: Book a class Pricing Contact us .*Section 25 The studio opens early.*… \(cut short\)$/m);
	assert.doesNotMatch(outline, /the outline is cut here/);

	// Links that run long: the outline is cut in its lists, says so, and still ends with what's in view.
	await page.evaluate(() => {
		const links = Array.from({ length: 80 }, (_, i) => Object.assign(document.createElement("a"), { href: `/timetable/${"spring-term-".repeat(12)}${i}`, textContent: `Week ${i + 1} ` }));
		document.body.prepend(...links);
	});
	const long = await page.evaluate(() => window.__contextpen.outline());
	assert.ok(long.length <= 9000, `the outline came to ${long.length} characters`);
	assert.match(long, /\n… \(the outline is cut here: \d+ more characters of it left out; what's in view follows\)\nIn view: /);
	assert.match(long, /\nScrolled \d+% down\.$/);
	await page.close();
});

test("a stroke is the pointer's that began it: a second finger doesn't take it over or leave ink behind, and an eraser stroke called off puts back what it faded", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"fingers",
		`<!doctype html><title>Fingers</title><body style="font:20px system-ui;margin:0;padding:120px"><h1>Spring timetable</h1><p>Classes for every age.</p></body>`,
		{ width: 1000, height: 700 },
		{ hasTouch: true }
	);
	const cdp = await page.context().newCDPSession(page);
	/** The fingers on the screen as they are now, [x, y] each: the browser presses, moves and lifts them to match. */
	const fingers = (type, points = []) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
	const marks = () =>
		page.evaluate(() => [...window.__contextpen.state.marks.values()].map((entry) => ({ id: entry.mark.id, xs: (entry.mark.stroke?.pieces ?? []).flatMap((piece) => piece.points.map((point) => point.x)) })));
	const ghosts = () => page.evaluate(() => document.querySelectorAll('svg[data-contextpen="ink"] g.live').length);

	// A pen stroke with one finger; a second comes down and moves while it draws, and lifts before it does.
	await page.locator('.dock [data-tool="pen"]').click();
	await fingers("touchStart", [[200, 400]]);
	for (let x = 220; x <= 300; x += 20) await fingers("touchMove", [[x, 402]]);
	await fingers("touchStart", [
		[300, 402],
		[700, 560],
	]);
	for (let step = 1; step <= 4; step += 1) {
		await fingers("touchMove", [
			[300 + step * 20, 403],
			[700 + step * 15, 560 + step * 5],
		]);
	}
	await fingers("touchMove", [[400, 404]]);
	for (let x = 420; x <= 520; x += 20) await fingers("touchMove", [[x, 404]]);
	await fingers("touchEnd");
	await until(async () => (await marks()).length === 1, "the stroke's mark");
	await page.waitForTimeout(200);
	const all = await marks();
	assert.equal(all.length, 1, "one mark, the first finger's");
	const [mark] = all;
	assert.ok(mark.xs.length > 4 && mark.xs.every((x) => x >= 195 && x <= 525), `the stroke is the first finger's alone (${Math.min(...mark.xs)}–${Math.max(...mark.xs)})`);
	assert.equal(await ghosts(), 0, "no ink left behind");

	// The eraser goes over the mark, and the browser calls the touch off: the mark is back as it was.
	await page.locator('.dock [data-tool="eraser"]').click();
	const look = () =>
		page.evaluate((id) => {
			const entry = window.__contextpen.state.marks.get(id);
			return { group: entry.group.style.opacity, badge: entry.badge.style.opacity };
		}, mark.id);
	await fingers("touchStart", [[240, 402]]);
	for (let x = 260; x <= 360; x += 20) await fingers("touchMove", [[x, 403]]);
	assert.deepEqual(await look(), { group: "0.22", badge: "0.22" }, "faded as the eraser goes over it");
	await fingers("touchCancel");
	await until(async () => (await look()).group === "", "the mark to come back");
	assert.deepEqual(await look(), { group: "", badge: "" });
	assert.equal((await marks()).length, 1, "still there");
	assert.equal(await ghosts(), 0, "the eraser's trail gone");
	await page.close();
});

/** A scene drawn once, as a page draws one that changes only now and then; WebGL drawn once, kept and not kept. */
const STILL_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Still</title><style>body { margin: 0; font: 16px system-ui; } canvas { display: block; margin-bottom: 12px; }</style></head><body>
<div id="stage"></div>
<canvas id="once" aria-label="Once" width="300" height="160"></canvas>
<canvas id="kept" aria-label="Kept" width="300" height="160"></canvas>
<script>
for (const [id, preserveDrawingBuffer, color] of [["once", false, [0.15, 0.4, 0.9]], ["kept", true, [0.1, 0.7, 0.3]]]) {
	const gl = document.getElementById(id).getContext("webgl", { preserveDrawingBuffer });
	window.glOk = Boolean(gl);
	if (!gl) continue;
	gl.clearColor(...color, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
}
</script>
<script type="module">
import * as THREE from "./three.js";
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setSize(420, 280);
renderer.domElement.setAttribute("aria-label", "Still");
document.getElementById("stage").append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color("#f4f4f5");
const camera = new THREE.PerspectiveCamera(50, 420 / 280, 0.1, 100);
camera.position.set(0, 0, 4);
const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: "#e5484d" }));
ball.name = "Ball";
scene.add(ball);
renderer.render(scene, camera);
window.ready = true;
</script></body></html>`;

test("a canvas's picture for Claude is never a blank box: a scene drawn only now and then is drawn again for it, a cleared WebGL canvas gives none; a stroke's points share one budget", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "still");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "three.js"), readFileSync(join(ROOT, "web/vendor/three/three.js")));
	const { page, board } = await openPage("still", STILL_PAGE, { width: 900, height: 800 });
	await page.waitForFunction(() => window.ready === true);
	if (!(await page.evaluate(() => window.glOk))) {
		await page.close();
		return t.skip("no WebGL in this browser");
	}
	// Long after they were drawn: what doesn't keep its picture has shown it, and been cleared.
	await page.waitForTimeout(300);
	/** A loop round a point of a canvas, as the person draws one. */
	const loopOn = (selector, x, y) =>
		page.evaluate(
			({ selector, x, y }) => {
				const box = document.querySelector(selector).getBoundingClientRect();
				const centre = { x: box.left + scrollX + x, y: box.top + scrollY + y };
				const points = Array.from({ length: 36 }, (_, i) => ({ x: centre.x + 40 * Math.cos((i / 35) * Math.PI * 2.1), y: centre.y + 32 * Math.sin((i / 35) * Math.PI * 2.1) }));
				const mark = window.__contextpen.stroke(points, "pen");
				return { id: mark.id, reading: mark.reading };
			},
			{ selector, x, y }
		);
	const still = await loopOn("#stage canvas", 210, 140);
	assert.match(still.reading, /the mesh Ball/);
	const once = await loopOn("#once", 150, 80);
	assert.match(once.reading, /the canvas "Once"/);
	const kept = await loopOn("#kept", 150, 80);
	const markOf = async (id) => (await call(`/api/marks?board=${board.id}`)).data.marks.find((mark) => mark.id === id);
	await until(async () => Boolean((await markOf(still.id))?.frame && (await markOf(kept.id))?.frame), "the pictures of the scene and of the kept canvas", 10_000);
	/** The colour at a place in a picture the hub keeps, as fractions of its width and height. */
	const colourAt = (file, fx, fy) =>
		page.evaluate(
			async ({ src, fx, fy }) => {
				const image = new Image();
				image.src = src;
				await image.decode();
				const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
				const context = canvas.getContext("2d");
				context.drawImage(image, 0, 0);
				const [r, g, b] = context.getImageData(Math.round(image.width * fx), Math.round(image.height * fy), 1, 1).data;
				return { r, g, b };
			},
			{ src: `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`, fx, fy }
		);
	const ball = await colourAt((await markOf(still.id)).frame, 0.5, 0.5);
	assert.ok(ball.r > 150 && ball.g < 110 && ball.b < 110, `the scene drawn again for its picture, its ball red (${JSON.stringify(ball)})`);
	const green = await colourAt((await markOf(kept.id)).frame, 0.2, 0.2);
	assert.ok(green.g > 120 && green.r < 90, `the kept canvas's picture (${JSON.stringify(green)})`);
	// The cleared one gives no picture at all: Claude has its words.
	await page.waitForTimeout(800);
	assert.ok(!(await markOf(once.id)).frame, "no blank picture of the cleared canvas");

	// A page's own hook is given one budget for all of a stroke's points, and a new one for the next stroke.
	const { page: map } = await openPage(
		"budget",
		`<!doctype html><title>Map</title><body style="margin:0"><canvas id="map" aria-label="Map" width="400" height="300" style="display:block"></canvas>
		<script>window.budgets = []; window.contextpen = { describe(x, y, canvas, budget) { window.budgets.push(budget); return x < 200 ? { id: "west", name: "West", kind: "region" } : { id: "east", name: "East", kind: "region" }; } };</script></body>`,
		{ width: 800, height: 600 }
	);
	const stroke = () =>
		map.evaluate(() => {
			const points = Array.from({ length: 36 }, (_, i) => ({ x: 200 + 120 * Math.cos((i / 35) * Math.PI * 2.1), y: 150 + 90 * Math.sin((i / 35) * Math.PI * 2.1) }));
			return window.__contextpen.stroke(points, "pen").reading;
		});
	assert.match(await stroke(), /the region (West|East)/);
	const first = await map.evaluate(() => ({ calls: window.budgets.length, budgets: new Set(window.budgets).size, triangles: typeof window.budgets[0]?.triangles }));
	assert.ok(first.calls > 10, `the stroke was read at its points (${first.calls})`);
	assert.deepEqual({ budgets: first.budgets, triangles: first.triangles }, { budgets: 1, triangles: "number" });
	await stroke();
	assert.equal(await map.evaluate(() => new Set(window.budgets).size), 2, "a new budget for the next stroke");
	await map.close();
	await page.close();
});

/** A canvas drawn through a bitmap renderer, as a worker's frames are shown: no context a review can paint frames into. */
const BITMAP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Bits</title><style>body { margin: 0; padding: 40px; font: 16px system-ui; } canvas { display: block; border: 1px solid #ddd; }</style></head><body>
<canvas id="bits" aria-label="Bits" width="400" height="240"></canvas>
<script>
const bits = document.getElementById("bits").getContext("bitmaprenderer");
const scratch = new OffscreenCanvas(400, 240);
const paint = scratch.getContext("2d");
function frame(now) {
	const t = (now % 2000) / 2000;
	paint.fillStyle = "#fff";
	paint.fillRect(0, 0, 400, 240);
	paint.fillStyle = "#2563eb";
	paint.fillRect(20 + t * 300, 90, 60, 60);
	bits.transferFromImageBitmap(scratch.transferToImageBitmap());
	requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script></body></html>`;

test("a canvas a review covers with its film still reads as the canvas, and a mark on it carries a strip of the film", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("bits", BITMAP_PAGE, { width: 1000, height: 700 });
	await recordFromNow(page, 1_200);
	assert.equal(await page.locator(".rec .clip.film").count(), 1, "the canvas filmed");
	// The film shows in the canvas's place, the canvas see-through under it.
	await page.locator(".rec .ruler").click({ position: { x: 60, y: 8 } });
	const film = page.locator('#bits + [data-contextpen="film"]');
	await until(async () => (await film.count()) === 1 && (await film.evaluate((element) => getComputedStyle(element).display)) === "block", "the film over the canvas", 15_000);
	assert.equal(await page.locator("#bits").evaluate((canvas) => getComputedStyle(canvas).opacity), "0");
	const box = await page.locator("#bits").boundingBox();
	const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
	const centre = { x: box.x + scroll.x + 200, y: box.y + scroll.y + 120 };
	const ring = Array.from({ length: 40 }, (_, i) => ({ x: centre.x + 80 * Math.cos((i / 39) * Math.PI * 2.1), y: centre.y + 60 * Math.sin((i / 39) * Math.PI * 2.1) }));
	const drawn = await page.evaluate((points) => {
		const mark = window.__contextpen.stroke(points, "pen");
		return { id: mark.id, reading: mark.reading };
	}, ring);
	assert.match(drawn.reading, /the canvas "Bits".* at [\d.]+ s of the recording$/);
	await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.id === drawn.id && mark.strip), "the strip of its film at the hub", 15_000);
	// Closed: the canvas shows again, as it was.
	await page.locator(".rec .close").click();
	assert.equal(await page.locator("#bits").evaluate((canvas) => getComputedStyle(canvas).opacity), "1");
	await page.close();
});

test("a hold on a page with no hover style says so, rather than that it holds one; what the page's script opened stays", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage(
		"no-hover",
		`<!doctype html><title>Plain</title><style>body { font: 16px system-ui; margin: 40px; } .account { position: relative; display: inline-block; }
		.panel { display: none; position: absolute; top: 24px; left: 0; padding: 8px 12px; background: #fff; border: 1px solid #ddd; } .account.open .panel { display: block; }</style>
		<body><div class="account">Account<div class="panel"><a href="#">Sign out</a></div></div>
		<script>const account = document.querySelector(".account"); account.addEventListener("mouseenter", () => account.classList.add("open")); account.addEventListener("mouseleave", () => account.classList.remove("open"));</script></body>`,
		{ width: 1000, height: 700 }
	);
	const account = await page.locator(".account").boundingBox();
	await page.mouse.move(account.x + 8, account.y + 8);
	await page.keyboard.press("f");
	await page.locator(".held-pill", { hasText: 'No hover style to hold on "Account"' }).waitFor();
	await page.locator(".toast", { hasText: "No hover style to hold here: draw on it as it is · F lets go" }).waitFor();
	// The page isn't told the pointer left, so the menu its script opened stays open to draw on.
	await page.mouse.move(600, 500, { steps: 4 });
	assert.equal(await page.locator(".account .panel").evaluate((element) => getComputedStyle(element).display), "block");
	const panel = await page.locator(".account .panel").boundingBox();
	const mark = await page.evaluate(
		(box) => window.__contextpen.stroke([{ x: box.x - 6 + scrollX, y: box.y - 6 + scrollY }, { x: box.x + box.width + 6 + scrollX, y: box.y + box.height + 6 + scrollY }], "box"),
		panel
	);
	assert.match(mark.reading, /, with "Account" held hovered$/);
	assert.match(mark.context, /held hovered \(the page has no hover style to hold: only what its scripts show was kept\)$/);
	await page.keyboard.press("f");
	await page.locator(".held-pill").waitFor({ state: "hidden" });
	await page.close();
});

test("a notice from the hub offers what it can do: a site's requests held back are let through from the page, which says so", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const site = createServer((req, res) => {
		const url = new URL(req.url, "http://site");
		if (url.pathname === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(`<!doctype html><title>Feed</title><body style="font:16px system-ui;padding:40px"><h1>Feed</h1>
<script>window.poll = async (times) => { const statuses = []; for (let i = 0; i < times; i += 1) statuses.push((await fetch("/echo?poll=1")).status); return statuses; };</script></body>`);
		}
		if (url.pathname === "/echo") {
			res.writeHead(200, { "content-type": "application/json" });
			return res.end("{}");
		}
		res.writeHead(404);
		res.end();
	});
	// A site elsewhere: an address the hub doesn't take for a dev server on this machine.
	await new Promise((ready) => site.listen(0, "::", ready));
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	try {
		const { status, data: board } = await call("/api/boards", { target: `http://[::ffff:127.0.0.1]:${site.address().port}/`, cwd: join(HOME, "held-site"), scripts: true });
		assert.equal(status, 200, JSON.stringify(board));
		assert.equal(board.remote, true);
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		// The page asks for one thing over and over: the hub holds it back, and the page hears so, with a way through.
		const held = await page.evaluate(() => window.poll(42));
		assert.deepEqual(held.slice(-2), [429, 429]);
		const notice = page.locator(".toast", { hasText: "ContextPen is holding back GET /echo?poll=1" });
		await notice.waitFor();
		assert.match(await notice.textContent(), /the page sent it 41 times in 10 s/);
		await notice.locator("button", { hasText: "Let it through" }).click();
		const done = page.locator(".toast", { hasText: "Let through: reload if part of the page didn't load" });
		await done.waitFor();
		assert.equal(await done.locator("button").textContent(), "Reload");
		assert.deepEqual(await page.evaluate(() => window.poll(5)), [200, 200, 200, 200, 200], "let through, its requests go again");
	} finally {
		await page.close();
		site.close();
	}
});

test("on a page with scripts of its own, Send is the hub's frame: the person's click sends, and nothing the page runs can", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	// A dark page that says so: the frame over Send must stay see-through on it.
	const { page, board } = await openPage(
		"framed-send",
		`<!doctype html><html style="color-scheme: dark"><head><title>Framed</title></head><body style="background:#111;color:#eee;font:16px system-ui"><h1>Pricing</h1><p class="plan">Solo, 12 a month</p><p class="team">Team, 40 a month</p></body></html>`
	);
	// This board's own: other pages of the file's project may have marks and Sends of their own waiting.
	const sends = async () => (await call("/api/inbox", { cwd: CWD })).data.sends.filter((send) => send.board === board.id);
	const sendKey = process.platform === "darwin" ? "Meta+Enter" : "Control+Enter";
	try {
		await call("/api/inbox", { cwd: CWD });
		const first = await boxElement(page, "h1");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((one) => one.id === first.id), "the mark at the hub");
		const dock = page.locator(".dock span.send.framed.ready", { hasText: "Send 1" });
		await dock.waitFor();

		// Everything a script of the page can try: the kit's own Send, the hub's route with the board's secret, a click
		// of its own making on the frame, a look inside it, a word to it.
		const tried = await page.evaluate(async () => {
			window.__contextpen.send();
			const kit = new URL(document.querySelector('script[src*="/kit.js"]').src);
			const asked = await fetch(`${kit.origin}/api/send`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-contextpen-secret": kit.searchParams.get("secret") },
				body: JSON.stringify({ board: kit.searchParams.get("board") }),
			}).then((response) => response.json());
			const frame = document.querySelector("contextpen-layer").shadowRoot.querySelector(".dock .send iframe");
			frame.click();
			frame.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
			frame.parentElement.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
			frame.contentWindow.postMessage({ contextpen: "send", flushed: true, press: true }, "*");
			let inside = "kept out";
			try {
				inside = frame.contentDocument ? "reached" : "kept out";
				frame.contentWindow.document.querySelector("button").click();
				inside = "reached";
			} catch {}
			return { asked, inside, from: new URL(frame.src).origin === kit.origin };
		});
		assert.equal(tried.asked.ok, false, "the hub's route turns the page's own request down");
		assert.equal(tried.asked.fromPage, true);
		assert.equal(tried.inside, "kept out");
		assert.equal(tried.from, true, "the frame is the hub's");
		await page.locator(".toast", { hasText: "Click Send to send your mark to Claude" }).waitFor();
		// A key can't either: ⌘↵ points at Send, and the keys card doesn't offer it.
		await page.mouse.click(700, 500);
		await page.keyboard.press(sendKey);
		await page.locator(".dock .send.nudge").waitFor();
		await new Promise((done) => setTimeout(done, 400));
		assert.deepEqual(await sends(), [], "nothing is on its way to Claude");
		assert.equal(await page.locator(".dock .send", { hasText: "Sending…" }).count(), 0);

		// The frame is see-through, dark page or not: Send shows its own blue under it.
		const shot = (await dock.screenshot()).toString("base64");
		const probe = await browser.newPage();
		const pixel = await probe.evaluate(async (data) => {
			const image = new Image();
			image.src = `data:image/png;base64,${data}`;
			await image.decode();
			const canvas = new OffscreenCanvas(image.width, image.height);
			const context = canvas.getContext("2d");
			context.drawImage(image, 0, 0);
			return [...context.getImageData(Math.round(image.width * 0.85), Math.round(image.height * 0.25), 1, 1).data];
		}, shot);
		await probe.close();
		assert.deepEqual(pixel, [37, 99, 235, 255], "the button's own colour shows through the frame");

		// The person's own click: it goes.
		await dock.click();
		await page.locator(".dock .send", { hasText: "Sending…" }).waitFor();
		await until(async () => (await sends()).length === 1, "the Send at the hub");
		const taken = await call("/api/marks/take", { board: board.id, send: (await sends())[0].id, willAck: true });
		assert.equal(taken.data.count, 1, JSON.stringify(taken.data));
		await call("/api/marks/ack", { lease: taken.data.lease, via: "send" });
		await page.locator(".toast", { hasText: "Your mark went to Claude" }).waitFor();

		// One mark of several, from its row: its Send is a frame too, and stays the same frame while the list is redrawn.
		const second = await boxElement(page, ".plan");
		const third = await boxElement(page, ".team");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.length === 2, "both marks at the hub");
		await page.locator('.dock [data-action="tray"]').click();
		await page.locator(".tray .go.framed.ready").nth(1).waitFor();
		await page.evaluate(() => {
			window.rowFrames = [...document.querySelector("contextpen-layer").shadowRoot.querySelectorAll(".tray .go iframe")];
		});
		await call("/api/inbox", { cwd: CWD, working: true });
		await page.locator(".dock .claude", { hasText: "Claude" }).waitFor();
		await call("/api/inbox", { cwd: CWD, working: false });
		await boxElement(page, "h1");
		await page.locator(".tray .go.framed.ready").nth(2).waitFor();
		assert.equal(await page.evaluate(() => window.rowFrames.length === 2 && window.rowFrames.every((frame) => frame.isConnected && frame.parentElement.classList.contains("ready"))), true, "the rows' frames weren't made anew");
		const row = page.locator(".tray li", { hasText: "Team, 40 a month" });
		await row.locator(".go.framed.ready").click();
		await until(async () => (await sends()).length === 1, "the row's Send at the hub");
		assert.deepEqual((await sends())[0].ids, [third.id]);
		const one = await call("/api/marks/take", { board: board.id, send: (await sends())[0].id, ids: [third.id], willAck: true });
		assert.equal(one.data.count, 1);
		await call("/api/marks/ack", { lease: one.data.lease, via: "send" });
		await row.locator(".state", { hasText: "Sent to Claude" }).waitFor();
		await page.locator('.dock [data-action="tray"]').click();

		// And from the mark's own menu.
		await page.locator(".badge", { hasText: String(second.n) }).first().click();
		await page.locator('.reading-pill span[data-do="send"].framed.ready').click();
		await until(async () => (await sends()).length === 1, "the menu's Send at the hub");
		assert.deepEqual((await sends())[0].ids, [second.id]);
		await page.locator(".reading-pill").waitFor({ state: "detached" });
	} finally {
		await page.close();
	}
});

test("Send on a live dev server is the hub's frame too, and a site shown with its scripts has no Send on the page", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><html><head><title>Shop</title></head><body style="font:16px system-ui;padding:40px"><h1>Prices</h1><script>window.ran = true</script></body></html>`);
	});
	await new Promise((ready) => site.listen(0, "::", ready));
	const port = site.address().port;
	const cwd = join(HOME, "live-send");
	mkdirSync(cwd, { recursive: true });
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	const far = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	try {
		// The dev server, live on localhost: the page and the hub are different sites, and the frame still opens in it.
		const { data: board } = await call("/api/boards", { target: `http://localhost:${port}/`, cwd });
		assert.equal(board.live, true);
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		assert.equal(await page.evaluate(() => window.ran), true, "its own scripts run");
		await call("/api/inbox", { cwd });
		const mark = await boxElement(page, "h1");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((one) => one.id === mark.id), "the mark at the hub");
		await page.locator(".dock span.send.framed.ready", { hasText: "Send 1" }).click();
		await until(async () => (await call("/api/inbox", { cwd })).data.sends.length === 1, "the Send at the hub");

		// The same pages as a site that isn't on this machine, shown with its scripts: no Send on the page, no frame for
		// it, and the hub sends nothing for it from any page.
		const { data: remote } = await call("/api/boards", { target: `http://[::ffff:127.0.0.1]:${port}/`, cwd: join(HOME, "far-send"), scripts: true });
		assert.equal(remote.remote, true);
		await far.goto(remote.open);
		await far.locator(".dock").waitFor();
		await connected(remote.id);
		await call("/api/inbox", { cwd: join(HOME, "far-send") });
		await boxElement(far, "h1");
		await far.locator(".dock .count", { hasText: "1" }).waitFor();
		await far.locator(".dock.sendless").waitFor();
		assert.equal(await far.locator(".dock .send").isHidden(), true, "no Send on the dock");
		assert.equal(await far.locator("iframe.send-frame").count(), 0, "and no frame");
		await far.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
		await far.locator(".toast", { hasText: "Send in Claude Code" }).waitFor();
		assert.equal((await fetch(`${HUB}/send-frame?board=${remote.id}`, { headers: { "sec-fetch-dest": "iframe" } })).status, 404);
		const asked = await fetch(`${HUB}/api/send`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: HUB, "sec-fetch-site": "same-origin" },
			body: JSON.stringify({ board: remote.id }),
		}).then((response) => response.json());
		assert.equal(asked.ok, false);
		assert.equal(asked.fromPage, true);
		assert.equal((await call("/api/inbox", { cwd: join(HOME, "far-send") })).data.sends.length, 0);
	} finally {
		await page.close();
		await far.close();
		site.close();
	}
});

test("marks the hub gives back wait again: a Send waiting on them is over, and the page says they didn't reach Claude", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const cwd = join(HOME, "released");
	mkdirSync(cwd, { recursive: true });
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(board.open);
		await connected(board.id);
		// A session listens for the project; the person marks something and presses Send.
		await call("/api/inbox", { cwd });
		const mark = await boxElement(page, ".hero h1");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((one) => one.id === mark.id), "the mark at the hub");
		await page.locator(".dock .send:not(.away)", { hasText: "Send 1" }).click();
		await page.locator(".dock .send", { hasText: "Sending…" }).waitFor();
		// Claude Code takes it, its turn won't have it, and it gives it back.
		const taken = await call("/api/marks/take", { cwd, willAck: true });
		assert.equal(taken.data.count, 1, JSON.stringify(taken.data));
		assert.equal((await call("/api/marks/release", { lease: taken.data.lease })).status, 200);
		await page.locator(".toast", { hasText: "Your mark didn't reach Claude, so it's waiting again: Send, or it goes with your next message" }).waitFor({ timeout: 5_000 });
		// Send is back at once, not once its wait gives up, and the mark is listed as waiting.
		await page.locator(".dock .send:not([disabled])", { hasText: "Send 1" }).waitFor({ timeout: 3_000 });
		assert.equal(await page.evaluate((id) => window.__contextpen.state.marks.get(id).mark.status, mark.id), "pending");
		await page.locator('.dock [data-action="tray"]').click();
		await page.locator(".tray li .state", { hasText: "Waiting to go to Claude" }).waitFor();
	} finally {
		await page.close();
	}
});

/** Where a mark's number, its note and its ink are on the screen, each as a box; null where the mark has none. */
const markParts = (page) =>
	page.evaluate(() =>
		[...window.__contextpen.state.marks.values()].map((entry) => {
			const box = (element) => {
				if (!element?.isConnected) return null;
				const { left, top, right, bottom } = element.getBoundingClientRect();
				return { left, top, right, bottom };
			};
			return { n: entry.mark.n, badge: box(entry.badge), note: box(entry.note), ink: entry.group?.childNodes.length ? box(entry.group) : null };
		})
	);

/** How wide the page scrolls, and where the dock is on the screen. */
const pageAndDock = (page) =>
	page.evaluate(() => {
		const { left, top, right, bottom } = document.querySelector("contextpen-layer").shadowRoot.querySelector(".dock").getBoundingClientRect();
		return { width: document.documentElement.scrollWidth, window: { width: innerWidth, height: innerHeight }, dock: { left, top, right, bottom } };
	});

const WIDE = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Timetable</title></head>
<body style="margin:0;font:18px/1.5 system-ui"><main style="padding:24px">
	<h1 id="title" style="margin:0 0 16px">Summer timetable</h1>
	<p id="short" style="margin:0 0 16px">A short line of words.</p>
	<p id="lede">Every class starts with a warm up and ends with a stretch, so come ten minutes early and bring water.</p>
	<p style="text-align:right"><button id="book" style="font:inherit">Book a class</button></p>
</main></body></html>`;

test("marks made at a desktop's width never widen the page: on a phone they keep inside it and the dock stays on the screen; ink far along a wide anchor is fitted to it, and as drawn while the layout is", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("wide", WIDE, { width: 1280, height: 800 });
	// A box in the empty right of a short line, with a note beside it.
	const boxed = await page.evaluate(() => {
		const line = document.querySelector("#short").getBoundingClientRect();
		const points = [
			{ x: line.left + 800 + scrollX, y: line.top - 4 + scrollY },
			{ x: line.left + 960 + scrollX, y: line.bottom + 4 + scrollY },
		];
		return window.__contextpen.stroke(points, "box").id;
	});
	await page.keyboard.press("Escape");
	await page.evaluate((id) => window.__contextpen.editNote(id), boxed);
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("Put the price here");
	await page.keyboard.press("Enter");
	const drawn = (await markParts(page)).find((one) => one.n === 1);
	// Words typed on the blank right of the heading.
	const title = await page.locator("#title").boundingBox();
	await page.locator('.dock [data-tool="text"]').click();
	await page.mouse.click(1150, title.y + title.height / 2);
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("Room for a picture");
	await page.keyboard.press("Enter");
	// A box round the button at the right edge, resolved with an answer that sits beside its number.
	const button = await boxElement(page, "#book");
	await page.keyboard.press("Escape");
	await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.length === 3, "the marks to reach the hub");
	assert.equal((await call("/api/clear", { board: board.id, marks: [button.n], answer: "Made it the brand's green, with more room round it" })).data.resolved, 1);
	await page.locator(".badge.resolved .answer").waitFor();
	const answer = await page.locator(".badge.resolved .answer").boundingBox();
	assert.ok(answer.x >= 0 && answer.x + answer.width <= 1280, `the answer, by a number near the edge, reads in the window (${answer.x}–${answer.x + answer.width})`);
	// Claude's label by the button too.
	const { data: circled } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: { quote: "Book a class" }, label: "Make this the brand blue" } });
	assert.equal(circled.ok, true, JSON.stringify(circled));
	await page.waitForTimeout(300);
	const desk = await pageAndDock(page);
	assert.equal(desk.width, 1280, "nothing of the kit's makes the page wider: not a note at the edge, nor an answer beside a number");

	// The same board on a phone: the page is the phone's width, every number and note is inside it, and so is the dock.
	const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	try {
		await phone.goto(board.open);
		await phone.locator(".dock").waitFor();
		await until(async () => (await markParts(phone)).filter((one) => one.badge).length === 4, "the marks on the phone");
		await phone.waitForTimeout(400);
		const small = await pageAndDock(phone);
		assert.equal(small.width, 390, `the page as wide as the phone (${small.width})`);
		assert.equal(small.window.width, 390, "the phone doesn't zoom out to a wider page");
		assert.ok(small.dock.left >= 0 && small.dock.right <= 390 && small.dock.bottom <= 844, `the dock on the screen (${JSON.stringify(small.dock)})`);
		for (const one of await markParts(phone)) {
			for (const [part, box] of Object.entries({ number: one.badge, note: one.note, ink: one.ink })) {
				if (box) assert.ok(box.left >= -1 && box.right <= 391, `mark ${one.n}'s ${part} inside the page (${box.left}–${box.right})`);
			}
		}
		// The box keeps to the line it was drawn on, at its right end.
		const line = await phone.locator("#short").boundingBox();
		const box = (await markParts(phone)).find((one) => one.n === 1).ink;
		assert.ok(box.left >= line.x - 4 && box.right <= line.x + line.width + 4, `the box on its line (${box.left}–${box.right} of ${line.x}–${line.x + line.width})`);
	} finally {
		await phone.close();
	}

	// Narrowed in place and back: inside the page meanwhile, and then exactly where it was drawn.
	await page.setViewportSize({ width: 700, height: 800 });
	await until(async () => (await markParts(page)).every((one) => [one.badge, one.note, one.ink].every((box) => !box || box.right <= 701)), "the marks inside the narrower page");
	assert.equal((await pageAndDock(page)).width, 700);
	await page.setViewportSize({ width: 1280, height: 800 });
	await until(async () => (await page.evaluate((id) => window.__contextpen.state.marks.get(id).shift.x, boxed)) === 0, "the box back where it was drawn");
	const back = (await markParts(page)).find((one) => one.n === 1);
	assert.deepEqual(back.ink, drawn.ink, "the box exactly as drawn");
	assert.deepEqual(back.note, drawn.note, "its note exactly where it was written");
	await page.close();
});

const STICKY = `<!doctype html><html><head><title>Sticky</title><style>
body { margin: 0; font: 18px/1.5 system-ui; }
header { position: sticky; top: 0; z-index: 5; height: 68px; display: flex; align-items: center; gap: 24px; padding: 0 24px;
	background: rgba(255, 253, 249, 0.92); backdrop-filter: blur(8px); border-bottom: 1px solid #ddd; }
main { padding: 24px; max-width: 900px; }
</style></head><body>
<header id="bar"><b>Studio</b><a href="#" id="prices">Prices</a></header>
<main><h1>Summer timetable</h1>
<p id="lede" style="max-width:560px">Every class starts with a warm up and ends with a stretch.</p>
<p><button id="book" style="font:inherit">Book a class</button></p>
<div style="height:1600px"></div></main></body></html>`;

/** How a mark shows against the page's header: its ink drawn or not, its number shown, and the top of the clip its ink is cut to, on the screen. */
const underHeader = (page, id) =>
	page.evaluate((id) => {
		const entry = window.__contextpen.state.marks.get(id);
		const clip = entry.group.getAttribute("clip-path");
		const rect = clip ? document.querySelector(clip.slice(4, -1)).firstChild : null;
		return {
			drawn: entry.group.style.display !== "none",
			numbered: entry.badge.style.visibility !== "hidden",
			clipTop: rect ? Number(rect.getAttribute("y")) + entry.shift.y - scrollY : null,
		};
	}, id);
/** Whether a part of the kit is among what's at a point on the screen: where it's cut off, it isn't. */
const kitAt = (page, selector, point) =>
	page.evaluate(
		({ selector, point }) => document.querySelector("contextpen-layer").shadowRoot.elementsFromPoint(point.x, point.y).some((one) => one.matches?.(selector)),
		{ selector, point }
	);

test("ink, numbers and notes on what scrolls under a sticky header go under it as the page does; marks on the header stay on it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("sticky", STICKY, { width: 1100, height: 700 });
	const lede = await boxElement(page, "#lede");
	await page.keyboard.press("Escape");
	await page.evaluate((id) => window.__contextpen.editNote(id), lede.id);
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("Shorter, please");
	await page.keyboard.press("Enter");
	const nav = await boxElement(page, "#prices");
	await page.keyboard.press("Escape");
	const { data: circled } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: { quote: "Book a class" }, label: "Make this the brand blue" } });
	assert.equal(circled.ok, true, JSON.stringify(circled));
	const header = await page.locator("#bar").boundingBox();
	const edge = header.y + header.height;
	const scrollTo = async (y) => {
		await page.evaluate((y) => window.scrollTo(0, y), y);
		await page.waitForTimeout(200);
	};
	assert.deepEqual(await underHeader(page, lede.id), { drawn: true, numbered: true, clipTop: null });

	// The words' top under the header: the box is cut at the header's edge, and its number and note, over the header,
	// don't show there (nor take its clicks) though what's below it of the note does.
	const top = await page.evaluate(() => document.querySelector("#lede").getBoundingClientRect().top + scrollY);
	await scrollTo(top - edge + 4);
	const half = await underHeader(page, lede.id);
	assert.equal(half.drawn, true);
	assert.ok(half.clipTop !== null && Math.abs(half.clipTop - edge) < 1.5, `cut at the header's edge (${JSON.stringify(half)} against ${edge})`);
	const parts = (await markParts(page)).find((one) => one.n === lede.n);
	assert.ok(parts.badge.top < edge, "its number is up under the header");
	assert.equal(await kitAt(page, ".badge", { x: (parts.badge.left + parts.badge.right) / 2, y: Math.max(parts.badge.top + 2, 2) }), false, "no number over the header");
	assert.ok(parts.note.top < edge && parts.note.bottom > edge + 4, `its note runs from under the header (${parts.note.top}–${parts.note.bottom})`);
	assert.equal(await kitAt(page, ".ink-text", { x: parts.note.left + 6, y: edge - 3 }), false, "no note over the header");
	assert.equal(await kitAt(page, ".ink-text", { x: parts.note.left + 6, y: edge + 3 }), true, "its note below the header's edge");
	// The mark on the header itself stays on the header.
	assert.deepEqual(await underHeader(page, nav.id), { drawn: true, numbered: true, clipTop: null });
	const navParts = (await markParts(page)).find((one) => one.n === nav.n);
	assert.equal(await kitAt(page, ".badge", { x: (navParts.badge.left + navParts.badge.right) / 2, y: (navParts.badge.top + navParts.badge.bottom) / 2 }), true, "the header's own mark keeps its number");

	// Claude's circle and label on the button go under the header with the button.
	const button = await page.evaluate(() => document.querySelector("#book").getBoundingClientRect().top + scrollY);
	await scrollTo(button - edge + 8);
	const claude = await page.evaluate(() => [...window.__contextpen.state.marks.values()].find((one) => one.mark.author === "claude").mark.id);
	assert.ok(Math.abs((await underHeader(page, claude)).clipTop - edge) < 1.5, "Claude's circle cut at the header's edge");
	const label = await page.evaluate(() => {
		const note = [...window.__contextpen.state.marks.values()].find((one) => one.mark.author === "claude").note;
		const { top, bottom } = note.getBoundingClientRect();
		const cut = /inset\(\s*([\d.]+)px/.exec(note.style.clipPath)?.[1];
		return { top, bottom, shownFrom: top + Number(cut ?? 0) };
	});
	assert.ok(label.top >= edge || label.shownFrom >= edge - 1, `Claude's label shows only below the header (${JSON.stringify(label)})`);

	// Wholly under it, the box and its number go; back down, they're as drawn.
	await scrollTo(top + 200);
	assert.deepEqual(await underHeader(page, lede.id), { drawn: false, numbered: false, clipTop: null });
	await scrollTo(0);
	assert.deepEqual(await underHeader(page, lede.id), { drawn: true, numbered: true, clipTop: null });
	await page.close();
});

test("on the viewer's picture a mark's number and note keep to the stage, never over the marks listed beside it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// A wide picture with a sun near its right edge, made here.
	const folder = join(CWD, "stage");
	mkdirSync(folder, { recursive: true });
	const maker = await browser.newPage({ viewport: { width: 1600, height: 900 } });
	await maker.setContent(`<body style="margin:0;background:linear-gradient(90deg,#345,#7a9)"><div style="position:absolute;right:80px;top:380px;width:160px;height:120px;border-radius:50%;background:#fc6"></div></body>`);
	writeFileSync(join(folder, "wide.png"), await maker.screenshot());
	await maker.close();
	const { data: board } = await call("/api/boards", { target: "stage/wide.png", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.naturalWidth > 0);
	await connected(board.id);
	const picture = await page.evaluate(() => {
		const image = document.querySelector("#picture");
		const box = image.getBoundingClientRect();
		const scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight);
		const [width, height] = [image.naturalWidth * scale, image.naturalHeight * scale];
		return { x: box.left + (box.width - width) / 2, y: box.top + (box.height - height) / 2, width, height };
	});
	// A loop round the sun, with a note typed as it's drawn.
	await page.locator('.dock [data-tool="pen"]').click();
	const middle = { x: picture.x + picture.width * 0.9, y: picture.y + picture.height * 0.49 };
	const radius = { x: picture.width * 0.07, y: picture.height * 0.11 };
	await page.mouse.move(middle.x + radius.x, middle.y);
	await page.mouse.down();
	for (let i = 1; i <= 40; i += 1) await page.mouse.move(middle.x + radius.x * Math.cos((i / 40) * Math.PI * 2.05), middle.y + radius.y * Math.sin((i / 40) * Math.PI * 2.05));
	await page.mouse.up();
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("Make the sun smaller and warmer");
	await page.keyboard.press("Enter");
	// Claude's circle and label up in the picture's right corner.
	const { data: circled } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "picture", region: "0.86,0.15,0.12,0.15", label: "This corner is too bright for the title" } });
	assert.equal(circled.ok, true, JSON.stringify(circled));
	await page.waitForTimeout(300);
	const stage = await page.evaluate(() => {
		const { left, top, right, bottom } = document.querySelector(".stage").getBoundingClientRect();
		return { left, top, right, bottom };
	});
	const list = await page.evaluate(() => document.querySelector(".side").getBoundingClientRect().left);
	assert.ok(stage.right <= list + 1, "the list beside the stage");
	const marks = await markParts(page);
	assert.equal(marks.length, 2);
	for (const one of marks) {
		for (const [part, box] of Object.entries({ number: one.badge, note: one.note })) {
			assert.ok(box, `mark ${one.n} has its ${part}`);
			assert.ok(box.left >= stage.left && box.right <= stage.right && box.top >= stage.top && box.bottom <= stage.bottom, `mark ${one.n}'s ${part} on the stage (${JSON.stringify(box)} in ${JSON.stringify(stage)})`);
		}
	}
	await page.close();
});

test("Copy as Markdown on a live board names the dev server's page, not the hub's port it's shown on", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const dev = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><html><head></head><body style="font:16px system-ui;padding:40px"><h1>Prices</h1><p id="plan">The pro plan, billed yearly</p></body></html>`);
	});
	await new Promise((done) => dev.listen(0, "127.0.0.1", done));
	const port = dev.address().port;
	const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, permissions: ["clipboard-read", "clipboard-write"] });
	const page = await context.newPage();
	try {
		const { data: board } = await call("/api/boards", { target: `http://localhost:${port}/pricing?plan=pro`, cwd: CWD });
		assert.equal(board.live, true);
		assert.notEqual(new URL(board.open).port, String(port));
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		await boxElement(page, "#plan");
		await page.keyboard.press("Escape");
		await page.locator('.dock [data-action="tray"]').click();
		await page.locator(".tray footer button", { hasText: "Copy as Markdown" }).click();
		const copied = await page.evaluate(() => navigator.clipboard.readText());
		// A page with no title is named by its host: the dev server's, as the address under it is.
		assert.deepEqual(copied.split("\n").slice(0, 3), [`## Marks on localhost:${port}`, "", `http://localhost:${port}/pricing?plan=pro`]);
		assert.match(copied, /- \[ \] #1 boxed /);
	} finally {
		await context.close();
		dev.close();
	}
});

test("a canvas's change sent to a page that isn't a canvas says where those go; another it doesn't know stays plain", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("no-canvas", `<!doctype html><title>Plain</title><body style="font:16px system-ui;padding:40px"><h1>A plain page</h1></body>`);
	const { data } = await call("/api/command", { board: board.id, cmd: { type: "canvas", add: [{ id: "api", text: "API" }] } });
	assert.notEqual(data.ok, true);
	assert.equal(data.error, "This page takes no canvas changes: they go to a canvas board (contextpen boards lists them).");
	const other = await call("/api/command", { board: board.id, cmd: { type: "juggle" } });
	assert.notEqual(other.data.ok, true);
	assert.match(other.data.error ?? "", /juggle/);
	await page.close();
});

const RENDERED = `<h1 id="title">Pricing</h1><p class="plan" style="width:300px">Solo, 12 a month</p><p class="team" style="width:300px">Team, 40 a month</p>`;

/**
 * What React 19 does to a document it hydrates when the server's markup doesn't match (clearContainerSparingly in
 * react-dom): out of <html>, <head> and <body> goes everything but those three, scripts, styles and style sheets, one
 * removeChild each. Then it renders the page itself. No React here: the test does the same to the document.
 */
const clearAsReactDoes = (page, rendered = RENDERED) =>
	page.evaluate((rendered) => {
		const clear = (container) => {
			for (const node of [...container.childNodes]) {
				if (node.nodeType === Node.DOCUMENT_TYPE_NODE) continue;
				if (/^(HTML|HEAD|BODY)$/.test(node.nodeName)) clear(node);
				else if (!/^(SCRIPT|STYLE)$/.test(node.nodeName) && !(node.nodeName === "LINK" && node.rel.toLowerCase() === "stylesheet")) container.removeChild(node);
			}
		};
		clear(document);
		document.body.insertAdjacentHTML("afterbegin", rendered);
	}, rendered);

/** The layer as the page has it: whether it's on the page, and what it shows there. */
const layerNow = (page) =>
	page.evaluate(() => {
		const host = window.theLayer ?? document.querySelector("contextpen-layer");
		const ink = window.theInk ?? document.querySelector('svg[data-contextpen="ink"]');
		const shows = (element) => Boolean(element) && element.getBoundingClientRect().width > 0;
		return {
			on: host?.parentNode === document.documentElement && ink?.parentNode === document.documentElement,
			same: document.querySelectorAll("contextpen-layer").length === 1 && document.querySelector("contextpen-layer") === host,
			marks: window.__contextpen.state.marks.size,
			numbers: [...host.shadowRoot.querySelectorAll(".badge")].filter(shows).length,
			strokes: [...ink.querySelectorAll("g[data-mark]")].filter(shows).length,
			dock: shows(host.shadowRoot.querySelector(".dock")),
			rows: [...host.shadowRoot.querySelectorAll(".tray li")].filter(shows).length,
			tool: window.__contextpen.state.tool,
		};
	});

test("a page that clears its document of what it didn't render (React, hydrating one that didn't match) gets the layer back as it was: the marks, the dock, the open list, and a Send that still sends", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("layer-back", `<!doctype html><html><head><title>Hydrated</title><style>body { font: 16px system-ui; padding: 40px }</style></head><body>${RENDERED}</body></html>`);
	const sends = async () => (await call("/api/inbox", { cwd: CWD })).data.sends.filter((send) => send.board === board.id);
	/** How far the ink of a mark is from the thing it's on, as the page shows both now. */
	const inkOff = (id, selector) =>
		page.evaluate(
			([id, selector]) => {
				const ink = document.querySelector(`svg[data-contextpen="ink"] g[data-mark="${id}"]`)?.getBoundingClientRect();
				const on = document.querySelector(selector).getBoundingClientRect();
				return ink ? Math.max(Math.abs(ink.left - on.left), Math.abs(ink.top - on.top), Math.abs(ink.right - on.right), Math.abs(ink.bottom - on.bottom)) : Infinity;
			},
			[id, selector]
		);
	try {
		await call("/api/inbox", { cwd: CWD });
		const first = await boxElement(page, "#title");
		await page.keyboard.press("Escape");
		const second = await boxElement(page, ".plan");
		await page.keyboard.press("Escape");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.length === 2, "both marks at the hub");
		await page.locator('.dock [data-action="tray"]').click();
		await page.locator(".dock span.send.framed.ready", { hasText: "Send 2" }).waitFor();
		await page.locator(".tray .go.framed.ready").nth(1).waitFor();
		await page.evaluate(() => {
			window.theLayer = document.querySelector("contextpen-layer");
			window.theInk = document.querySelector('svg[data-contextpen="ink"]');
		});
		const before = await layerNow(page);
		assert.deepEqual(before, { on: true, same: true, marks: 2, numbers: 2, strokes: 2, dock: true, rows: 2, tool: "pointer" });
		const near = await inkOff(first.id, "#title");
		assert.ok(near < 40, `the ink is round the title (${near})`);

		// The document cleared and rendered again: the layer went with what the page didn't own.
		await clearAsReactDoes(page);
		await page.waitForFunction(() => window.theLayer.isConnected && window.theInk.isConnected, null, { timeout: 5_000 }).catch(() => {});
		assert.deepEqual(await layerNow(page), before, "the layer is back as it was");
		// The marks are on what the page rendered in place of what they were made on.
		await until(async () => Math.abs((await inkOff(first.id, "#title")) - near) < 2, "the first mark's ink round the title again");
		await until(async () => (await inkOff(second.id, ".plan")) < 40, "the second mark's ink round its paragraph again");

		// Its frames loaded again when it was moved: Send is ready once more, in the dock and in the list, and sends.
		await page.locator(".tray .go.framed.ready").nth(1).waitFor();
		await page.locator(".tray li", { hasText: "Solo, 12 a month" }).locator(".go.framed.ready").click();
		await until(async () => (await sends()).length === 1, "the row's Send at the hub");
		assert.deepEqual((await sends())[0].ids, [second.id]);
		const one = await call("/api/marks/take", { board: board.id, send: (await sends())[0].id, ids: [second.id], willAck: true });
		assert.equal(one.data.count, 1);
		await call("/api/marks/ack", { lease: one.data.lease, via: "send" });
		const dock = page.locator(".dock span.send.framed.ready", { hasText: "Send 1" });
		await dock.click();
		await until(async () => (await sends()).length === 1, "the dock's Send at the hub");
		const rest = await call("/api/marks/take", { board: board.id, send: (await sends())[0].id, willAck: true });
		assert.equal(rest.data.count, 1, JSON.stringify(rest.data));
		await call("/api/marks/ack", { lease: rest.data.lease, via: "send" });

		// A page that builds a whole new <html> (an older React did, on the same mismatch): the layer goes onto that one.
		await page.evaluate((rendered) => {
			document.removeChild(document.documentElement);
			const html = document.createElement("html");
			html.innerHTML = `<head><title>Hydrated</title><style>body { font: 16px system-ui; padding: 40px }</style></head><body>${rendered}</body>`;
			document.append(html);
		}, RENDERED);
		await page.waitForFunction(() => window.theLayer.isConnected && window.theInk.isConnected, null, { timeout: 5_000 }).catch(() => {});
		assert.deepEqual(await layerNow(page), before, "the layer is on the new <html>, as it was");
		await until(async () => (await inkOff(first.id, "#title")) < 40, "the first mark's ink round the new title");
		// What the page grows by from now on is followed too, once the marks have been placed on it: the ink moves down
		// with the title.
		await new Promise((done) => setTimeout(done, 600));
		await page.evaluate(() => document.body.insertAdjacentHTML("afterbegin", '<div style="height:120px">A banner</div>'));
		await until(async () => (await inkOff(first.id, "#title")) < 40, "the ink follows the new page as it changes", 3_000);
	} finally {
		await page.close();
	}
});

test("a page that takes the layer off again and again isn't fought: it's put back later and later, and stays once the page lets it", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("layer-fought", `<!doctype html><html><head><title>Fought</title></head><body style="font:16px system-ui;padding:40px">${RENDERED}</body></html>`);
	try {
		const first = await boxElement(page, "#title");
		await page.keyboard.press("Escape");
		// The page removes the layer whenever it finds it under <html>, the moment it's put there.
		await page.evaluate(() => {
			window.theLayer = document.querySelector("contextpen-layer");
			window.theInk = document.querySelector('svg[data-contextpen="ink"]');
			window.puts = [];
			window.guard = new MutationObserver(() => {
				if (!window.theLayer.isConnected) return;
				window.puts.push(performance.now());
				window.theLayer.remove();
				window.theInk.remove();
			});
			window.guard.observe(document.documentElement, { childList: true });
			window.theLayer.remove();
			window.theInk.remove();
		});
		await new Promise((done) => setTimeout(done, 1_300));
		// Still answering (no loop of putting back and taking off), and the tries come further and further apart.
		const puts = await page.evaluate(() => window.puts);
		assert.ok(puts.length >= 3 && puts.length <= 5, `put back a few times in the first second or so, not in a loop: ${puts.length}`);
		const gaps = puts.slice(1).map((at, index) => at - puts[index]);
		assert.ok(gaps.at(-1) >= 200 && gaps.at(-1) > gaps[0], `each try waits longer than the one before: ${gaps.map(Math.round)}`);
		// While it's off the page, the kit takes no key: X would clear marks nobody can see.
		assert.equal(await page.evaluate(() => window.theLayer.isConnected), false);
		await page.keyboard.press("x");
		assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 1, "X with the layer off the page cleared nothing");

		// The page lets it be: the next try stays, with the mark.
		await page.evaluate(() => window.guard.disconnect());
		await page.waitForFunction(() => window.theLayer.isConnected && window.theInk.isConnected, null, { timeout: 10_000, polling: 100 });
		const now = await layerNow(page);
		assert.deepEqual({ on: now.on, same: now.same, marks: now.marks, numbers: now.numbers, strokes: now.strokes, dock: now.dock }, { on: true, same: true, marks: 1, numbers: 1, strokes: 1, dock: true });
		assert.equal(await page.evaluate((id) => window.__contextpen.state.marks.has(id), first.id), true);
		await page.keyboard.press("x");
		assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 0, "and X is the kit's again");
	} finally {
		await page.close();
	}
});

/** Things of a page's own that take keys, and things that don't; every key the page gets is listed in `heard`. */
const KEYED = `<!doctype html><html><head><title>Keys of the page's own</title></head><body style="font:16px system-ui;padding:40px">
	<h1 id="title">Keys</h1>
	<p><button id="plain" style="font:inherit">A button</button> <a id="link" href="#here">A link</a> <span id="tab" role="tab" tabindex="0">A tab</span> <x-press id="press" role="button" tabindex="0">A button of the page's own make</x-press></p>
	<p><x-field id="custom"></x-field> <span id="closed" style="display:inline-block"></span> <span id="open" style="display:inline-block"></span></p>
	<div id="grid" tabindex="0" style="width:300px;padding:8px;border:1px solid #ccc">A grid that takes keys</div>
	<ul role="menu" style="list-style:none;padding:0"><li><button id="item" role="menuitem" tabindex="-1" style="font:inherit">Rename</button></li></ul>
	<canvas id="game" tabindex="-1" width="120" height="40" style="border:1px solid #ccc"></canvas>
	<main id="main" tabindex="-1"><p id="words" style="width:300px">Words in the page's main part</p></main>
	<script>
		window.fields = {};
		for (const [id, mode] of [["custom", "closed"], ["closed", "closed"]]) {
			const shadow = document.getElementById(id).attachShadow({ mode });
			shadow.innerHTML = '<input style="font:inherit;width:160px">';
			window.fields[id] = shadow.querySelector("input");
		}
		document.getElementById("open").attachShadow({ mode: "open" }).innerHTML = '<div tabindex="0" style="padding:8px;border:1px solid #ccc">In an open root</div>';
		window.heard = [];
		document.addEventListener("keydown", (event) => window.heard.push(event.key + (event.defaultPrevented ? "!" : "")));
	</script></body></html>`;

test("a bare key is the page's while the person is in something of the page's that takes keys: a closed shadow root, a custom element, what the page put in the tab order, a menu, a focusable canvas; a button, a link or the page itself leaves it the kit's", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page } = await openPage("page-keys", KEYED);
	const marks = () => page.evaluate(() => window.__contextpen.state.marks.size);
	const tool = () => page.evaluate(() => window.__contextpen.state.tool);
	const heard = () => page.evaluate(() => window.heard.splice(0));
	/** A click in the middle of something of the page's, as the person would to use it. */
	const clickOn = async (selector) => {
		const box = await page.locator(selector).boundingBox();
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	};
	try {
		await boxElement(page, "#title");
		await page.keyboard.press("Escape");
		assert.equal(await marks(), 1);
		await heard();

		// A field in a closed shadow root: the kit sees only its host, a custom element or not. The letters are typed.
		for (const id of ["custom", "closed"]) {
			await clickOn(`#${id}`);
			assert.equal(await page.evaluate((id) => document.activeElement.id, id), id, `the focus is in #${id}`);
			for (const key of ["x", "p", "d", "h", "1", "?"]) await page.keyboard.press(key);
			assert.equal(await marks(), 1, `X in #${id}'s field cleared nothing`);
			assert.equal(await tool(), "pointer", `P and 1 in #${id}'s field picked no tool`);
			assert.equal(await page.locator("section.keys").isHidden(), true, `? in #${id}'s field opened no keys card`);
			assert.equal(await page.evaluate((id) => window.fields[id].value, id), "xpdh1?", `#${id}'s field has what was typed`);
			assert.deepEqual(await heard(), ["x", "p", "d", "h", "1", "?"], "the page heard them, not prevented");
		}
		// Its own undo, too: the kit's would take the mark back.
		await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
		assert.equal(await marks(), 1, "⌘Z in the field is the field's");
		await heard();

		// What the page put in the tab order, here or in an open shadow root, a menu's item, and a canvas made to take the
		// keyboard: each is the page's to work with keys.
		const theirs = [
			["#grid", () => clickOn("#grid")],
			["#open", () => clickOn("#open")],
			["#item", () => page.evaluate(() => document.getElementById("item").focus())],
			["#game", () => clickOn("#game")],
		];
		for (const [what, focus] of theirs) {
			await focus();
			await page.keyboard.press("x");
			await page.keyboard.press("p");
			assert.equal(await marks(), 1, `X on ${what} cleared nothing`);
			assert.equal(await tool(), "pointer", `P on ${what} picked no tool`);
			assert.deepEqual(await heard(), ["x", "p"], `the page heard the keys on ${what}, not prevented`);
		}

		// A button, a link, a tab, a custom element that says it's a button, or a part of the page that only takes the
		// focus (a skip link's target): none of them has a use for a letter, so the kit's shortcuts go on working after
		// a click on one.
		const ours = [
			["#plain", () => clickOn("#plain")],
			["#link", () => page.evaluate(() => document.getElementById("link").focus())],
			["#tab", () => clickOn("#tab")],
			["#press", () => clickOn("#press")],
			["#main", () => clickOn("#words")],
		];
		for (const [what, focus] of ours) {
			await focus();
			assert.equal(await page.evaluate(() => document.activeElement.id), what.slice(1), `the focus is on ${what}`);
			await page.keyboard.press("p");
			assert.equal(await tool(), "pen", `P with the focus on ${what} is the pen`);
			await page.keyboard.press("v");
			assert.equal(await tool(), "pointer");
			assert.deepEqual(await heard(), [], `the page didn't hear the kit's keys on ${what}`);
		}

		// A page being edited as a whole (design mode) has every key.
		await page.evaluate(() => (document.designMode = "on"));
		await clickOn("#words");
		await page.keyboard.press("x");
		assert.equal(await marks(), 1, "X in a page in design mode cleared nothing");
		await page.evaluate(() => (document.designMode = "off"));

		// And with the keyboard on the page itself, X is the kit's as ever.
		await page.evaluate(() => document.activeElement?.blur());
		await heard();
		await page.keyboard.press("x");
		assert.equal(await marks(), 0, "X on the page itself clears it");
		assert.deepEqual(await heard(), [], "and the page didn't hear that one");
	} finally {
		await page.close();
	}
});

/**
 * A site that changes its page without loading it: a bar that stays, and a part rendered for the address. Its pages
 * have the same shape, so a selector made on one names another's button too. `go(path)` goes there as a router does
 * (the address pushed, then the page rendered); `go(path, "keep")` keeps the elements and changes what they say, as a
 * framework does where two pages share a shape. A #fragment is a page of its own only as #/team.
 */
const ROUTED = `<!doctype html><html><head><title>Shop</title><style>body { margin: 0; font: 16px system-ui } nav { padding: 12px 40px; border-bottom: 1px solid #ccc } main { padding: 40px }</style></head><body>
	<nav><a href="/">Home</a> <a href="/pricing">Pricing</a> <b id="brand">Acme shop</b></nav>
	<main id="app"></main>
	<script>
		const pages = {
			"/": '<h1 id="pricing">Welcome</h1><p><button class="cta">Book a free trial</button></p>',
			"/pricing": '<h1>Pricing</h1><p><button class="cta">Contact sales</button></p>',
			"/#/team": '<h1>The team</h1><p><button class="cta">Meet them</button></p>',
		};
		const app = document.getElementById("app");
		const where = () => location.pathname + (/^#[!/]/.test(location.hash) ? location.hash : "");
		let shown = null;
		window.render = (how) => {
			shown = where();
			const html = pages[shown] ?? "<h1>Nothing here</h1><p><button class='cta'>Go home</button></p>";
			if (how !== "keep") return void (app.innerHTML = html);
			const fresh = document.createElement("div");
			fresh.innerHTML = html;
			for (const name of ["h1", ".cta"]) app.querySelector(name).textContent = fresh.querySelector(name).textContent;
		};
		window.go = (path, how) => {
			history.pushState({}, "", path);
			window.render(how);
		};
		const moved = () => {
			if (where() !== shown) window.render();
		};
		addEventListener("popstate", moved);
		addEventListener("hashchange", moved);
		window.render();
	</script></body></html>`;

/** The routed site, on a port of its own: every address of it answers the same page. */
const routedSite = async () => {
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(ROUTED);
	});
	await new Promise((ready) => site.listen(0, "::", ready));
	return site;
};

/** How a mark shows on the page now: its ink, its number, and how far its ink is from a thing of the page's. */
const markOnPage = (page, id, selector = null) =>
	page.evaluate(
		([id, selector]) => {
			const entry = window.__contextpen.state.marks.get(id);
			if (!entry) return null;
			const ink = entry.group?.isConnected && entry.group.style.display !== "none" ? entry.group.getBoundingClientRect() : null;
			const on = selector ? document.querySelector(selector)?.getBoundingClientRect() : null;
			return {
				ink: Boolean(ink && ink.width > 0),
				number: Boolean(entry.badge) && getComputedStyle(entry.badge).visibility !== "hidden",
				...(selector ? { off: ink && on ? Math.round(Math.max(Math.abs(ink.left - on.left), Math.abs(ink.top - on.top), Math.abs(ink.right - on.right), Math.abs(ink.bottom - on.bottom))) : null } : {}),
			};
		},
		[id, selector]
	);
const OFF_PAGE = { ink: false, number: false };
/** Whether a mark shows round a thing of the page's: its ink and its number, the ink within a stroke's width of it. */
const showsOn = async (page, id, selector) => {
	const now = await markOnPage(page, id, selector);
	return Boolean(now?.ink && now.number && now.off !== null && now.off < 30);
};
const escape = (page) => page.keyboard.press("Escape");

test("on a site that changes its page without loading, a mark stays with the page it was made on: off the site's other pages, listed, back when the person is, and Claude reads which page", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const site = await routedSite();
	const port = site.address().port;
	const cwd = join(HOME, "routed");
	mkdirSync(cwd, { recursive: true });
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	try {
		const { data: board } = await call("/api/boards", { target: `http://localhost:${port}/`, cwd });
		assert.equal(board.live, true);
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		assert.equal(await page.evaluate(() => typeof window.navigation?.addEventListener), "function", "this browser says when its address changes");

		// On the home page the person boxes its button and the bar's name, and Claude circles the button.
		const home = await boxElement(page, ".cta");
		await escape(page);
		const bar = await boxElement(page, "#brand");
		await escape(page);
		const ref = await page.evaluate(() => window.__contextpen.describe(document.querySelector(".cta")).ref);
		const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: ref } });
		assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
		const claude = drawn.data.mark.id;
		const kept = async () => (await call(`/api/marks?board=${board.id}&status=all&author=all`)).data.marks;
		await until(async () => (await kept()).length === 3, "the three marks at the hub");
		assert.deepEqual(
			(await kept()).map((mark) => mark.page),
			["/", "/", "/"],
			"each mark keeps the page it was made on, as a path of the site"
		);
		assert.equal(await showsOn(page, home.id, ".cta"), true);

		// To the pricing page, as a router goes there. Its button has the home page's selector: the marks made on the home
		// page's aren't on it, now or once the page is laid out again. The bar is the same bar: its mark stays.
		await page.evaluate(() => window.go("/pricing"));
		await until(async () => JSON.stringify(await markOnPage(page, home.id)) === JSON.stringify(OFF_PAGE), "the home page's mark to go off the pricing page", 3_000);
		await until(async () => JSON.stringify(await markOnPage(page, claude)) === JSON.stringify(OFF_PAGE), "Claude's mark to go off it too", 3_000);
		await page.setViewportSize({ width: 1010, height: 700 });
		await page.evaluate(() => window.__contextpen.relayout());
		await new Promise((done) => setTimeout(done, 700));
		assert.deepEqual(await markOnPage(page, home.id), OFF_PAGE, "still off it after a layout");
		assert.deepEqual(await markOnPage(page, claude), OFF_PAGE);
		assert.equal(await showsOn(page, bar.id, "#brand"), true, "the bar's mark stays on the bar");
		// They're listed, with where they are.
		await page.locator('.dock [data-action="tray"]').click();
		assert.match(await page.locator(".tray li", { hasText: "Book a free trial" }).first().locator(".state").textContent(), /on another page: \/$/);
		assert.doesNotMatch(await page.locator(".tray li", { hasText: "Acme shop" }).locator(".state").textContent(), /another page/);
		await page.locator('.dock [data-action="tray"]').click();
		// Claude can't draw on one by its number here, and reads that it's elsewhere.
		const onIt = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: `#${home.n}` } });
		assert.notEqual(onIt.data.ok, true);
		assert.match(onIt.data.error ?? "", /on another page of the site \(\/\)/);
		const read = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
		assert.match(read.data.text, new RegExp(`- #${home.n} \\(theirs\\) [^\\n]*\\(on another page of the site: /\\)`));
		assert.doesNotMatch(read.data.text, new RegExp(`- #${bar.n} \\(theirs\\) [^\\n]*another page`));

		// A mark made here is this page's.
		const pricing = await boxElement(page, ".cta");
		await escape(page);
		await until(async () => (await kept()).some((mark) => mark.id === pricing.id), "the pricing page's mark at the hub");
		assert.equal((await kept()).find((mark) => mark.id === pricing.id).page, "/pricing");

		// Back, by the browser's own button: the home page's marks are on its button again, and the pricing page's is off.
		await page.evaluate(() => history.back());
		await until(async () => (await showsOn(page, home.id, ".cta")) && (await showsOn(page, claude, ".cta")), "the home page's marks back on its button", 4_000);
		await until(async () => JSON.stringify(await markOnPage(page, pricing.id)) === JSON.stringify(OFF_PAGE), "the pricing page's mark to go off the home page", 3_000);
		assert.equal(await page.evaluate(() => document.querySelector(".cta").textContent), "Book a free trial");

		// A site that keeps its elements from page to page and changes what they say: the same button, another thing.
		await page.evaluate(() => window.go("/pricing", "keep"));
		await until(async () => JSON.stringify(await markOnPage(page, home.id)) === JSON.stringify(OFF_PAGE), "the home page's mark to go off the button once it says something else", 3_000);
		await until(async () => showsOn(page, pricing.id, ".cta"), "the pricing page's mark back on its button", 4_000);
		assert.equal(await showsOn(page, bar.id, "#brand"), true);
		await page.evaluate(() => history.back());
		await until(async () => showsOn(page, home.id, ".cta"), "the home page's mark back again", 4_000);

		// A place in the page (#pricing) isn't another page: the marks stay. A page named after the # (#/team) is.
		await page.evaluate(() => (location.hash = "#pricing"));
		await new Promise((done) => setTimeout(done, 900));
		assert.equal(new URL(page.url()).hash, "#pricing");
		assert.equal(await showsOn(page, home.id, ".cta"), true, "a jump to a place in the page keeps its marks");
		assert.equal(await showsOn(page, claude, ".cta"), true);
		await page.evaluate(() => (location.hash = "#/team"));
		await until(async () => JSON.stringify(await markOnPage(page, home.id)) === JSON.stringify(OFF_PAGE), "the home page's mark to go off the team's page", 3_000);
		await page.evaluate(() => history.back());
		await until(async () => showsOn(page, home.id, ".cta"), "the home page's mark back from the team's page", 4_000);

		// What Claude reads: the board's address, and under the one mark made elsewhere on the site, where. By the dev
		// server's own address, never the port that shows it.
		const text = await marksText(board);
		assert.ok(text.includes(`(http://localhost:${port}/)`), text);
		assert.equal(text.split("made on:").length - 1, 1, text);
		assert.match(text, new RegExp(`boxed the button "Contact sales"[^\\n]*\\n   made on: http://localhost:${port}/pricing\\n`));
		assert.doesNotMatch(text, new RegExp(`:${new URL(board.open).port}(?!\\d)`));

		// The pricing page loaded afresh: only its own mark is drawn, on its button. The others, the bar's among them (a
		// selector alone can't say it's the same bar), wait in the list for their page.
		await page.evaluate(() => window.go("/pricing"));
		await page.reload();
		await page.locator(".dock").waitFor();
		await connected(board.id);
		await until(async () => showsOn(page, pricing.id, ".cta"), "the pricing page's mark drawn on its button");
		await page.evaluate(() => window.__contextpen.relayout());
		await new Promise((done) => setTimeout(done, 700));
		for (const id of [home.id, claude, bar.id]) assert.deepEqual(await markOnPage(page, id), OFF_PAGE, "a mark of another page isn't drawn on this one");
		assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 4, "and all four are kept");
		// Home by the site's own way there: its marks are drawn, Claude's too.
		await page.evaluate(() => window.go("/"));
		await until(async () => (await showsOn(page, home.id, ".cta")) && (await showsOn(page, claude, ".cta")) && (await showsOn(page, bar.id, "#brand")), "the home page's marks drawn when the person is back", 5_000);
		assert.deepEqual(await markOnPage(page, pricing.id), OFF_PAGE);
	} finally {
		await page.close();
		site.close();
	}
});

test("where the browser doesn't say that the address changed, the kit sees it soon after; a mark kept before marks knew their page shows as it did", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const site = await routedSite();
	const port = site.address().port;
	const cwd = join(HOME, "routed-quietly");
	mkdirSync(cwd, { recursive: true });
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	// A browser without the Navigation API: a pushState there makes no event at all.
	await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined, configurable: true }));
	try {
		const { data: board } = await call("/api/boards", { target: `http://localhost:${port}/`, cwd });
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		assert.equal(await page.evaluate(() => window.navigation), undefined);
		const home = await boxElement(page, ".cta");
		await escape(page);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.id === home.id), "the mark at the hub");
		// A mark as the hub kept them before: the same one, with no page of its own.
		const { page: _page, id: _id, n: _n, ...older } = (await call(`/api/marks?board=${board.id}`)).data.marks[0];
		const posted = await fetch(`${HUB}/api/marks`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: `http://localhost:${PORT}` },
			body: JSON.stringify({ ...older, id: "m_older0001", board: board.id }),
		});
		assert.equal(posted.status, 200, await posted.clone().text());
		await until(async () => showsOn(page, "m_older0001", ".cta"), "the older mark drawn");

		await page.evaluate(() => window.go("/pricing"));
		await until(async () => JSON.stringify(await markOnPage(page, home.id)) === JSON.stringify(OFF_PAGE), "the home page's mark to go off the pricing page", 3_000);
		await page.evaluate(() => window.__contextpen.relayout());
		await new Promise((done) => setTimeout(done, 700));
		assert.deepEqual(await markOnPage(page, home.id), OFF_PAGE);
		// The older one has no page to be kept to: it's found by its selector, as it always was.
		assert.equal(await showsOn(page, "m_older0001", ".cta"), true, "a mark with no page of its own shows as before");
		await page.evaluate(() => history.back());
		await until(async () => showsOn(page, home.id, ".cta"), "the home page's mark back on its button", 4_000);
	} finally {
		await page.close();
		site.close();
	}
});

test("the page a mark was made on is the site's own, never an address of the hub's: a site shown with its scripts on a host of the hub's, and one shown through the hub without them", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const site = await routedSite();
	const port = site.address().port;
	const asked = `http://[::ffff:127.0.0.1]:${port}`;
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	const plain = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	try {
		// With its scripts, on a host name of the hub's (cp-b-….localhost), opened at its pricing page.
		const { data: remote } = await call("/api/boards", { target: `${asked}/pricing`, cwd: join(HOME, "routed-far"), scripts: true });
		assert.equal(remote.remote, true);
		// The site's own address, as the hub writes it.
		const own = new URL(remote.page).origin;
		assert.equal(new URL(own).port, String(port));
		assert.match(new URL(remote.open).hostname, /^cp-b-[a-z0-9-]+\.localhost$/);
		await page.goto(remote.open);
		await page.locator(".dock").waitFor();
		await connected(remote.id);
		const there = await boxElement(page, ".cta");
		await escape(page);
		await page.evaluate(() => window.go("/"));
		const home = await boxElement(page, ".cta");
		await escape(page);
		const kept = async () => (await call(`/api/marks?board=${remote.id}`)).data.marks;
		await until(async () => (await kept()).length === 2, "both marks at the hub");
		assert.deepEqual(
			(await kept()).map((mark) => [mark.id, mark.page]),
			[
				[there.id, "/pricing"],
				[home.id, "/"],
			]
		);
		const text = await marksText(remote);
		assert.ok(text.includes(`(${own}/pricing)`), text);
		assert.equal(text.split("made on:").length - 1, 1, text);
		assert.match(text, new RegExp(`boxed the button "Book a free trial"[^\\n]*\\n   made on: ${own.replace(/[.[\]]/g, "\\$&")}/\\n`));
		assert.doesNotMatch(text, /cp-b-|localhost/);

		// Without its scripts, through the hub: one page, at one address. A mark there has no page but the board's.
		const { data: shown } = await call("/api/boards", { target: `${asked}/pricing`, cwd: join(HOME, "routed-plain") });
		assert.equal(shown.proxied, true);
		await plain.goto(shown.open);
		await plain.locator(".dock").waitFor();
		await connected(shown.id);
		const brand = await boxElement(plain, "#brand");
		await until(async () => (await call(`/api/marks?board=${shown.id}`)).data.marks.some((mark) => mark.id === brand.id), "the mark at the hub");
		assert.equal((await call(`/api/marks?board=${shown.id}`)).data.marks[0].page, undefined);
		const said = await marksText(shown);
		assert.ok(said.includes(`(${own}/pricing)`), said);
		assert.doesNotMatch(said, /made on:/);
	} finally {
		await page.close();
		await plain.close();
		site.close();
	}
});

test("a page Claude made keeps its marks from version to version: ?v= picks a version, and is no part of the page a mark is on", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { page, board } = await openPage("versions-marked", `<!doctype html><title>Options</title><body style="font:16px system-ui;padding:40px"><h1 id="title">Option A</h1></body>`);
	try {
		const mark = await boxElement(page, "#title");
		await escape(page);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((one) => one.id === mark.id), "the mark at the hub");
		assert.equal((await call(`/api/marks?board=${board.id}`)).data.marks[0].page, new URL(board.open).pathname);
		// Changed: the page loads again as version 2, with its mark. Version 1, asked for by ?v=1, has it too.
		writeFileSync(join(CWD, "versions-marked", "index.html"), `<!doctype html><title>Options</title><body style="font:16px system-ui;padding:40px"><h1 id="title">Option B</h1></body>`);
		await page.locator(".versions span", { hasText: "Version 2 of 2" }).waitFor();
		await until(async () => showsOn(page, mark.id, "#title"), "the mark drawn on version 2");
		await page.locator(".versions button", { hasText: "‹" }).click();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Option A" && Boolean(window.__contextpen));
		assert.match(page.url(), /\?v=1$/);
		await until(async () => showsOn(page, mark.id, "#title"), "the mark drawn on version 1");
		// A mark made on the earlier version is the page's as well, and shows on the latest.
		const earlier = await boxElement(page, "#title");
		await escape(page);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((one) => one.id === earlier.id), "the earlier version's mark at the hub");
		assert.equal((await call(`/api/marks?board=${board.id}`)).data.marks.find((one) => one.id === earlier.id).page, new URL(board.open).pathname);
		await page.locator(".versions button", { hasText: "Latest" }).click();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Option B" && Boolean(window.__contextpen));
		await until(async () => (await showsOn(page, mark.id, "#title")) && (await showsOn(page, earlier.id, "#title")), "both marks drawn on the latest version");
		assert.doesNotMatch(await marksText(board), /made on:/);
	} finally {
		await page.close();
	}
});
