/**
 * Holding a hover in a real browser: a held hover looks as the real one does (Tailwind's nested rules, the cascade
 * after it, its layer, the sheets after its own, a sheet a runtime writes afresh), the page's motion pauses and plays
 * on as its own CSS says, a big sheet is held at once, and letting go leaves the page as it was. Runs Chrome headless
 * through playwright-core (the tests' own dependency); skipped where there's no Chrome.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const SCRIPTS = new Set(["states.js", "recorder.js"]);
const PAGES = new Map();

let chromium = null;
try {
	({ chromium } = await import("playwright-core"));
} catch {
	// Not installed: every test here skips.
}

let browser = null;
let server = null;
let origin = null;
let why = chromium ? null : "playwright-core isn't installed (npm install --prefix test)";

before(async () => {
	if (!chromium) return;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	} catch (error) {
		why = `no Chrome to run (${String(error.message).split("\n")[0]})`;
		return;
	}
	server = createServer((req, res) => {
		const name = new URL(req.url, "http://localhost").pathname.slice(1);
		if (SCRIPTS.has(name)) {
			res.writeHead(200, { "content-type": "text/javascript" });
			res.end(readFileSync(join(ROOT, "web", name)));
		} else if (PAGES.has(name)) {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(PAGES.get(name));
		} else {
			res.writeHead(404);
			res.end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
	await browser?.close();
	if (server) {
		server.close();
		await once(server, "close");
	}
});

/** A page with `head` and `body`, and a holder made as the kit makes one: window.holder. */
const open = async (name, { head, body }) => {
	PAGES.set(
		name,
		`<!doctype html><html><head><meta charset="utf-8"><title>${name}</title>${head}</head><body>${body}
<script type="module">import { createHold } from "/states.js";
window.holder = createHold({ host: document.createElement("div"), isOurs: () => false });</script></body></html>`
	);
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	await page.goto(`${origin}/${name}`);
	await page.waitForFunction(() => window.holder);
	return page;
};

const computed = (page, selector, property) => page.locator(selector).evaluate((element, name) => getComputedStyle(element)[name], property);

/** Holds the hover of what `selector` names, as the kit does on F; what the hold says of itself. */
const hold = (page, selector) =>
	page.evaluate((one) => {
		const held = window.holder.hold({ hover: document.querySelector(one) });
		return { copies: held.copies, rules: held.rules, paused: held.paused.length };
	}, selector);

/** Every rule of the page's sheets, as text, and what of the hold could be left on the page. */
const traces = (page) =>
	page.evaluate(() => ({
		sheets: [...document.styleSheets].map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join("\n")),
		styles: document.querySelectorAll("style[data-contextpen]").length,
		classes: document.querySelectorAll('[class*="contextpen-"]').length,
		still: document.querySelectorAll("[data-contextpen-hover-held]").length,
	}));

/** The pointer over an element's middle: what the real hover looks like. */
const pointAt = async (page, selector) => {
	const box = await page.locator(selector).boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};

test("a hover held on Tailwind v4's nested rules, as a dev server serves them, stays as the pointer leaves", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await open("tailwind", {
		head: `<style>
@layer theme, base, components, utilities;
@layer base { button { background-color: rgb(240, 240, 240); } }
@layer utilities {
	.hidden { display: none; }
	.hover\\:bg-x { &:hover { @media (hover: hover) { background-color: rgb(255, 0, 0); } } }
	.group-hover\\:block { &:is(:where(.group):hover *) { @media (hover: hover) { display: block; } } }
}
</style>`,
		body: `<button class="hover:bg-x">Book a trial</button>
<div class="group" style="margin-top: 40px; width: 200px">Shop<div class="menu hidden group-hover:block">Shoes</div></div>`,
	});
	try {
		const before = await traces(page);
		const background = () => computed(page, "button", "backgroundColor");
		const menu = () => computed(page, ".menu", "display");
		assert.equal(await background(), "rgb(240, 240, 240)");
		await pointAt(page, "button");
		assert.equal(await background(), "rgb(255, 0, 0)", "the real hover, in this browser");

		const held = await hold(page, "button");
		await page.mouse.move(700, 600, { steps: 3 });
		assert.equal(await background(), "rgb(255, 0, 0)", "held, it stays as the pointer leaves");
		assert.ok(held.copies >= 2, "the rules about a hover it copied");
		assert.match(held.rules[0]?.selector ?? "", /hover\\:bg-x\):hover/, "the rule that styles it, for the words");
		await page.evaluate(() => window.holder.release());
		assert.equal(await background(), "rgb(240, 240, 240)", "let go, it's at rest");

		await pointAt(page, ".group");
		assert.equal(await menu(), "block", "the real group hover opens the menu");
		await hold(page, ".group");
		await page.mouse.move(700, 600, { steps: 3 });
		assert.equal(await menu(), "block", "held, the menu stays open");
		await page.evaluate(() => window.holder.release());
		assert.equal(await menu(), "none");
		assert.deepEqual(await traces(page), before, "let go, the page's sheets are as they were");
	} finally {
		await page.close();
	}
});

test("a held hover weighs in the cascade as the real one: a later rule still wins, a layer stays a layer, in a CSS-in-JS runtime's sheet too", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await open("cascade", {
		head: `<style>
p, span, button { display: block; margin: 0 0 24px; padding: 6px; width: 160px; }
.btn { background-color: rgb(200, 200, 200); }
.btn:hover { background-color: rgb(255, 0, 0); }
.btn.on { background-color: rgb(0, 0, 255); }
.nest { color: rgb(0, 0, 0); &:hover { color: rgb(255, 0, 0); } &.on { color: rgb(0, 0, 255); } }
@layer base { .tag:hover { color: rgb(255, 0, 0); background-color: rgb(255, 255, 0); } }
.tag { color: rgb(0, 128, 0); }
</style>
<style data-emotion="css">@layer base { .chip:hover { color: rgb(255, 0, 0); background-color: rgb(255, 255, 0); } } .chip { color: rgb(0, 128, 0); }</style>
<style id="locked">.pill:hover { background-color: rgb(255, 0, 0); }</style>
<script>const speedy = document.head.appendChild(document.createElement("style"));
speedy.id = "speedy";
speedy.sheet.insertRule(".knob { color: rgb(0, 128, 0); }");
speedy.sheet.insertRule("@layer base { .knob:hover { color: rgb(255, 0, 0); background-color: rgb(255, 255, 0); } }");</script>`,
		body: `<button class="btn on">On</button><button class="btn off">Off</button><span class="nest on">Nested on</span>
<span class="nest off">Nested off</span><span class="tag">Tag</span><span class="chip">Chip</span><span class="pill">Pill</span>
<span class="knob">Knob</span>`,
	});
	try {
		// A sheet that won't take a rule: its copies go in a sheet of the kit's own.
		await page.evaluate(() => {
			document.getElementById("locked").sheet.insertRule = () => {
				throw new DOMException("Not here", "HierarchyRequestError");
			};
		});
		const before = await traces(page);
		const runtimeRules = () => page.evaluate(() => [document.querySelector("style[data-emotion]"), document.getElementById("speedy")].map((style) => style.sheet.cssRules.length));
		const cases = [
			[".btn.on", "backgroundColor"],
			[".btn.off", "backgroundColor"],
			[".nest.on", "color"],
			[".nest.off", "color"],
			[".tag", "color"],
			[".tag", "backgroundColor"],
			[".chip", "color"],
			[".chip", "backgroundColor"],
			[".pill", "backgroundColor"],
			[".knob", "color"],
			[".knob", "backgroundColor"],
		];
		for (const [selector, property] of cases) {
			await page.mouse.move(900, 650);
			const rest = await computed(page, selector, property);
			await pointAt(page, selector);
			const hovered = await computed(page, selector, property);
			await hold(page, selector);
			await page.mouse.move(900, 650, { steps: 2 });
			assert.equal(await computed(page, selector, property), hovered, `${selector} ${property}: held as hovered (at rest ${rest})`);
			assert.deepEqual(await runtimeRules(), [2, 2], "the sheets a CSS-in-JS runtime keeps aren't touched");
			await page.evaluate(() => window.holder.release());
			assert.equal(await computed(page, selector, property), rest, `${selector} ${property}: let go`);
		}
		assert.equal(await computed(page, ".btn.on", "backgroundColor"), "rgb(0, 0, 255)");
		assert.deepEqual(await traces(page), before, "let go, nothing of the hold is left");
	} finally {
		await page.close();
	}
});

test("copies a sheet can't take go just after it, so the page's later sheets still win; one turned off, or for another screen, holds nothing; a focus holds too", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await open("beside", {
		head: `<style>p, button { display: block; margin: 0 0 24px; padding: 6px; width: 160px; }</style>
<style data-emotion="css">.css-btn:hover { background-color: rgb(0, 0, 255); }</style>
<style id="own">.my-btn:hover { background-color: rgb(255, 0, 0); }</style>
<style data-emotion="css" media="(max-width: 10px)">.narrow:hover { color: rgb(255, 0, 0); }</style>
<style data-emotion="css" id="off">.off:hover { color: rgb(255, 0, 0); }</style>
<style>.field .hint { display: none; } .field:focus-within .hint { display: block; } .field input:focus-visible { outline: 3px solid rgb(255, 0, 0); }</style>`,
		body: `<button class="css-btn my-btn">Book</button><p class="narrow">Narrow</p><p class="off">Off</p>
<div class="card"><style data-emotion="css">@scope { .scoped:hover { color: rgb(255, 0, 0); } }</style><p class="scoped" id="inside">Inside</p></div>
<p class="scoped" id="outside">Outside</p>
<div class="field"><input aria-label="Name"><span class="hint">Your full name</span></div>`,
	});
	try {
		await page.evaluate(() => (document.getElementById("off").sheet.disabled = true));
		const before = await traces(page);
		for (const [selector, property] of [
			["button", "backgroundColor"],
			[".narrow", "color"],
			[".off", "color"],
			// A scope rooted where its <style> sits: the copy beside it is rooted there too.
			["#inside", "color"],
			["#outside", "color"],
		]) {
			await page.mouse.move(900, 650);
			const rest = await computed(page, selector, property);
			await pointAt(page, selector);
			const hovered = await computed(page, selector, property);
			await hold(page, selector);
			await page.mouse.move(900, 650, { steps: 2 });
			assert.equal(await computed(page, selector, property), hovered, `${selector} ${property}: held as hovered (at rest ${rest})`);
			await page.evaluate(() => window.holder.release());
			assert.equal(await computed(page, selector, property), rest, `${selector} ${property}: let go`);
		}
		assert.equal(await computed(page, "button", "backgroundColor"), "rgb(239, 239, 239)", "a button at rest");

		// The page puts a rule of its own in while the hover is held: letting go takes out only the kit's.
		await pointAt(page, "button");
		await hold(page, "button");
		await page.evaluate(() => document.getElementById("own").sheet.insertRule(".page { color: rgb(1, 2, 3); }", 0));
		await page.evaluate(() => window.holder.release());
		const own = (await traces(page)).sheets[2];
		assert.equal(own, ".page { color: rgb(1, 2, 3); }\n.my-btn:hover { background-color: rgb(255, 0, 0); }");
		await page.evaluate(() => document.getElementById("own").sheet.deleteRule(0));

		const hint = () => computed(page, ".hint", "display");
		await page.focus(".field input");
		assert.equal(await hint(), "block", "the real focus shows the hint");
		await page.evaluate(() => window.holder.hold({ focus: document.activeElement }));
		await page.evaluate(() => document.activeElement.blur());
		assert.equal(await hint(), "block", "held, the hint stays as the focus goes");
		assert.equal(await computed(page, ".field input", "outlineColor"), "rgb(255, 0, 0)", "and so does the focus ring");
		await page.evaluate(() => window.holder.release());
		assert.equal(await hint(), "none");
		assert.deepEqual(await traces(page), before, "let go, nothing of the hold is left");
	} finally {
		await page.close();
	}
});

test("a <style> a CSS runtime writes afresh as new classes appear (Tailwind's browser build) holds from the first F, and one a runtime adds to keeps one copy beside it", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await open("rebuilt", {
		head: `<script>
const built = document.head.appendChild(document.createElement("style"));
const seen = new Set();
const build = () => {
	let fresh = false;
	for (const element of document.querySelectorAll("[class]")) for (const name of element.classList) if (!seen.has(name)) fresh = Boolean(seen.add(name));
	if (fresh) built.textContent = ".btn { background-color: rgb(240, 240, 240); } .btn:hover { background-color: rgb(255, 0, 0); }";
};
build();
new MutationObserver(() => queueMicrotask(build)).observe(document.documentElement, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
const styled = document.head.appendChild(document.createElement("style"));
styled.setAttribute("data-styled", "active");
styled.append(".tag:hover { color: rgb(255, 0, 0); }");
window.mount = () => styled.append(".later { color: rgb(0, 0, 255); }");
</script>`,
		body: `<button class="btn">Book</button><p class="tag">Tag</p>`,
	});
	try {
		const before = await traces(page);
		await pointAt(page, "button");
		await hold(page, "button");
		await page.mouse.move(900, 650, { steps: 2 });
		assert.equal(await computed(page, "button", "backgroundColor"), "rgb(255, 0, 0)", "held, though its sheet was written again for the new classes");
		await page.evaluate(() => window.holder.release());
		assert.equal(await computed(page, "button", "backgroundColor"), "rgb(240, 240, 240)");
		assert.deepEqual(await traces(page), before, "let go, the runtime's sheet is as it was");

		// A component mounts while the hover is held: the runtime's sheet grows, and its copy is made again beside it.
		await pointAt(page, ".tag");
		await hold(page, ".tag");
		await page.evaluate(() => window.mount());
		await page.mouse.move(900, 650, { steps: 2 });
		assert.equal(await computed(page, ".tag", "color"), "rgb(255, 0, 0)");
		assert.equal(await page.evaluate(() => document.querySelectorAll("style[data-contextpen]").length), 1, "one copy beside it, not one for each time it grew");
		await page.evaluate(() => window.holder.release());
		assert.equal(await computed(page, ".tag", "color"), "rgb(0, 0, 0)");
		const after = await traces(page);
		assert.deepEqual([after.styles, after.classes, after.still], [0, 0, 0], "let go, nothing of the hold is left");
	} finally {
		await page.close();
	}
});

test("a sheet of thousands of rules, thousands of them about a hover, is held and let go at once: not searched through for each", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const rules = Array.from({ length: 20_000 }, (_, n) => (n % 10 ? `.r${n} { margin-left: ${n % 7}px; }` : `.r${n}:hover { color: rgb(1, 2, ${n % 255}); }`));
	const page = await open("big", { head: `<style>${rules.join("\n")}</style>`, body: `<p class="r0">Zero</p>` });
	try {
		const times = await page.evaluate(() => {
			const element = document.querySelector(".r0");
			const out = [];
			for (let run = 0; run < 3; run += 1) {
				const start = performance.now();
				const held = window.holder.hold({ hover: element });
				const copied = getComputedStyle(element).color;
				window.holder.release();
				out.push({ ms: performance.now() - start, copies: held.copies, copied, after: document.styleSheets[0].cssRules.length });
			}
			return out;
		});
		for (const run of times) {
			assert.equal(run.copies, 2000);
			assert.equal(run.copied, "rgb(1, 2, 0)", "held, it looks hovered");
			assert.equal(run.after, 20_000, "let go, the sheet is as it was");
		}
		// The quickest of three, so a busy machine doesn't decide it: a search through the sheet for each of the 2000
		// copies, going in and coming out, takes over a second.
		const quickest = Math.min(...times.map((run) => run.ms));
		assert.ok(quickest < 400, `held and let go in ${Math.round(quickest)} ms`);
	} finally {
		await page.close();
	}
});

test("the page's motion pauses while a hover is held, and after, its own animation-play-state works again", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await open("motion", {
		head: `<style>
@keyframes spin { to { transform: rotate(360deg); } }
.spin { width: 20px; height: 20px; background: red; animation: spin 1s linear infinite; }
.spin.stop { animation-play-state: paused; }
.dot::after { content: ""; display: block; width: 4px; height: 4px; animation: spin 1s linear infinite; }
</style>`,
		body: `<div class="spin"></div><div class="dot">Dot</div><div class="script">Script</div>
<script>window.scripted = document.querySelector(".script").animate([{ opacity: 1 }, { opacity: 0.2 }], { duration: 1000, iterations: Infinity });</script>`,
	});
	try {
		const states = () =>
			page.evaluate(() => {
				const css = document.getAnimations().filter((animation) => animation instanceof CSSAnimation);
				return { spin: css.find((one) => !one.effect.pseudoElement).playState, dot: css.find((one) => one.effect.pseudoElement).playState, script: window.scripted.playState };
			});
		assert.deepEqual(await states(), { spin: "running", dot: "running", script: "running" });
		const before = await traces(page);
		const held = await hold(page, ".spin");
		assert.equal(held.paused, 3);
		assert.deepEqual(await states(), { spin: "paused", dot: "paused", script: "paused" }, "held, everything waits");
		await page.evaluate(() => window.holder.release());
		assert.deepEqual(await states(), { spin: "running", dot: "running", script: "running" }, "let go, it plays on");
		assert.deepEqual(await traces(page), before);

		// The page's own CSS decides again: a class that pauses it pauses it.
		await page.evaluate(() => document.querySelector(".spin").classList.add("stop"));
		assert.equal((await states()).spin, "paused");
		await page.evaluate(() => document.querySelector(".spin").classList.remove("stop"));
		assert.equal((await states()).spin, "running");
	} finally {
		await page.close();
	}
});
