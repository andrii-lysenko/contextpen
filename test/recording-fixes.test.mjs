/**
 * Recording in a real browser: what the recorder measures, and what the review shows, for the motion a page makes.
 * Most cases load the recorder and the review straight into a page of their own (served from another origin than the
 * kit's scripts, as a page is); the last runs the whole kit against a hub, to see a mark drawn while reviewing carry
 * what moved. Runs Chrome headless through playwright-core; skipped where there's no Chrome.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkTrace, isBackgroundLoop, settledAt, traceText } from "../plugin/web/recording-words.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const HOME = mkdtempSync(join(tmpdir(), "contextpen-recording-"));

let chromium = null;
try {
	({ chromium } = await import("playwright-core"));
} catch {
	// Not installed: every test here skips.
}
let browser = null;
let why = chromium ? null : "playwright-core isn't installed (npm install --prefix test)";

/** The kit's scripts, from an origin of their own, as the hub serves them to a page. */
let scripts = null;
/** The test pages, by name, from another origin. */
const pages = new Map();
let site = null;

const serve = (handler) =>
	new Promise((done) => {
		const server = createServer(handler);
		server.listen(0, "127.0.0.1", () => done(server));
	});
const origin = (server) => `http://127.0.0.1:${server.address().port}`;

before(async () => {
	if (!chromium) return;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	} catch (error) {
		why = `no Chrome to run (${String(error.message).split("\n")[0]})`;
		return;
	}
	const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };
	scripts = await serve((req, res) => {
		const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[/\\]+/, "");
		if (!path.startsWith("web/")) return res.writeHead(404).end();
		try {
			const body = readFileSync(join(ROOT, path));
			res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream", "access-control-allow-origin": "*", "cache-control": "no-store" }).end(body);
		} catch {
			res.writeHead(404).end();
		}
	});
	site = await serve((req, res) => {
		const html = pages.get(new URL(req.url, "http://x").pathname.slice(1));
		if (!html) return res.writeHead(404).end();
		res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(html);
	});
});

after(async () => {
	await browser?.close();
	scripts?.close();
	site?.close();
	rmSync(HOME, { recursive: true, force: true });
});

/**
 * A page with the recorder (and the review) loaded: `window.recorder`, and `window.review(trace, live, { others,
 * versus, films })` to open a recording over it, `others` being earlier recordings of the page ({ id, at, duration,
 * trace }) to compare with, `films` its canvases' films ({ id, url, canvas }). The marks the review adds are in
 * `window.added` (and, as the kit keeps them, in `window.marks`, which a test may set), taking `window.addDelay` ms to
 * arrive; what it sends is in `window.sent`, and what it says it covers with a film in `window.covers`. What it says a
 * stroke drawn now is on is `window.moment(found)`, as the kit asks it. Elements are named as the kit would: "the
 * div", by a selector of where they are.
 */
const page = (name, { style = "", body = "", script = "" }) => {
	pages.set(
		name,
		`<!doctype html>
<html>
<head><meta charset="utf-8"><title>${name}</title><style>body { margin: 20px; font: 16px system-ui; } ${style}</style></head>
<body>
${body}
<script type="module">
import { createRecorder, holdPage } from "${origin(scripts)}/web/recorder.js";
import { openReview, REVIEW_STYLE } from "${origin(scripts)}/web/recording-review.js";
const pathOf = (element) => {
	const parts = [];
	for (let node = element; node && node !== document.body; node = node.parentElement) parts.unshift(\`\${node.tagName.toLowerCase()}:nth-child(\${[...node.parentElement.children].indexOf(node) + 1})\`);
	return ["body", ...parts].join(" > ");
};
const describe = (element) => ({ human: \`the \${element.tagName.toLowerCase()}\`, selector: pathOf(element) });
window.recorder = createRecorder({ isOurs: (node) => Boolean(node.closest?.("[data-kit]")) || node.getRootNode?.()?.host?.dataset?.kit !== undefined, describe });
window.holdPage = holdPage;
window.added = [];
window.marks = [];
window.sent = [];
window.covers = [];
window.addDelay = 0;
window.review = (trace, live, { others = [], versus = null, films = null } = {}) => {
	const host = document.createElement("div");
	host.dataset.kit = "";
	document.body.append(host);
	const root = host.attachShadow({ mode: "open" });
	root.append(Object.assign(document.createElement("style"), { textContent: REVIEW_STYLE }));
	const kit = {
		isOurs: (node) => node === host || node.getRootNode?.() === root,
		addMark: async (mark) => {
			window.added.push(mark);
			const made = { id: \`m\${window.added.length}\`, n: window.added.length, author: "person", status: "pending", note: "", ...mark };
			window.marks.push({ mark: made });
			if (window.addDelay) await new Promise((done) => setTimeout(done, window.addDelay));
			return made;
		},
		toast: () => {},
		send: (ids) => window.sent.push(...ids),
		marks: () => window.marks,
		setMoment: (fn) => {
			window.moment = fn;
		},
		recordings: async () => others.map(({ id, at, duration }) => ({ id, at, duration })),
		recording: async (id) => others.find((one) => one.id === id) ?? null,
		filmLayer: (node) => document.body.append(node),
		cover: (canvas, on) => window.covers.push([canvas.id, on]),
	};
	return openReview({ root, id: "r_test01", trace, live, kit, versus, films });
};
/** The review's own elements, in its shadow root. */
window.inReview = (selector) => document.querySelector("[data-kit]")?.shadowRoot?.querySelector(selector) ?? null;
window.ready = true;
</script>
<script>${script}</script>
</body>
</html>
`
	);
	return `${origin(site)}/${name}`;
};

const open = async (url, viewport = { width: 1000, height: 700 }, options = {}) => {
	const tab = await browser.newPage({ viewport, ...options });
	const errors = [];
	tab.on("pageerror", (error) => errors.push(error.message));
	await tab.goto(url);
	await tab.waitForFunction(() => window.ready);
	return { tab, errors };
};

/** Records while `during` runs in the page, then a little longer; gives the trace. */
const record = async (tab, during, { settle = 400 } = {}) => {
	await tab.evaluate(() => window.recorder.start());
	await tab.waitForTimeout(50);
	await during();
	await tab.waitForTimeout(settle);
	return tab.evaluate(() => {
		const { trace, live } = window.recorder.stop();
		window.last = { trace, live };
		return trace;
	});
};

const SPRING = "cubic-bezier(.34, 1.56, .64, 1)";

test("motion by the translate, scale and rotate properties and by scaleY is measured, overshoot and all; what can't be measured fails its check", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("springs", {
		style: `.box { width: 80px; height: 40px; margin: 10px; background: #2563eb; }
.rise.on { animation: rise 450ms ${SPRING} both; }
@keyframes rise { from { translate: 0 40px } to { translate: 0 0 } }
.grow { transition: scale 450ms ${SPRING}; }
.grow.on { scale: 1.3; }
.tall.on { animation: tall 450ms ${SPRING} both; }
@keyframes tall { from { transform: scaleY(0.5) } to { transform: scaleY(1) } }
.turn.on { animation: turn 450ms ${SPRING} both; }
@keyframes turn { from { rotate: -20deg } to { rotate: 0deg } }`,
		body: `<div class="box rise"></div><div class="box grow"></div><div class="box tall"></div><div class="box turn"></div>`,
	});
	const { tab, errors } = await open(url);
	try {
		// The springs are waited out, not timed: a busy machine draws fewer frames, and the motion takes longer to end.
		const trace = await record(tab, async () => {
			await tab.evaluate(() => document.querySelectorAll(".box").forEach((box) => box.classList.add("on")));
			await tab.waitForFunction(() => document.getAnimations().every((animation) => animation.playState === "finished"));
		});
		const checks = checkTrace(trace, [
			{ on: ".rise", maxOvershoot: "2%" },
			{ on: ".grow", maxOvershoot: "2%" },
			{ on: ".tall", maxOvershoot: "2%" },
			{ on: ".turn", maxOvershoot: "2%" },
		]);
		assert.equal(checks.lines.length, 4);
		assert.equal(checks.ok, false);
		for (const line of checks.lines) assert.match(line, /^✗ .*: overshoot 1\d% \(at most 2%\)$/, checks.lines.join("\n"));
		const text = traceText(trace);
		assert.match(text, /CSS animation "rise".*\n.*\n {4}as it played: translateY 40 px → -\d+(\.\d)? px at [\d.]+ s \(past where it ends\) → 0 px/, text);
		assert.match(text, /CSS transition of scale.*\n.*\n {4}as it played: scale 1× → 1\.\d+× at [\d.]+ s \(past where it ends\) → 1\.3×/, text);
		assert.match(text, /CSS animation "tall".*\n.*\n {4}as it played: scaleY 0\.5× → 1\.0\d× at [\d.]+ s \(past where it ends\) → 1×/, text);
		assert.doesNotMatch(text, /scaleX/, "only its height scaled");
		assert.match(text, /CSS animation "turn".*\n.*\n {4}as it played: rotate -20° → \d+(\.\d)?° at [\d.]+ s \(past where it ends\) → 0°/, text);

		// Not measured is said, and fails: an animation whose element had no slot for its frames, its keyframes unread.
		const blind = structuredClone(trace);
		const tall = blind.animations.find((animation) => animation.name === "tall");
		const { name, selector, tag, classes } = blind.elements.find((element) => element.id === tall.element);
		Object.assign(tall, { element: null, target: { name, selector, tag, classes }, keyframes: [] });
		const unmeasured = checkTrace(blind, [{ on: ".tall", maxOvershoot: "2%" }]);
		assert.equal(unmeasured.ok, false);
		assert.deepEqual(unmeasured.lines, [`✗ ${name} "tall": overshoot not measured (its element's frames weren't kept: the recording hit its limit of elements)`]);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("scrolling isn't motion: a style that moves nothing takes no slot, and an opacity transition has no edges that moved", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("scrolling", {
		style: `body { min-height: 3000px; } .note { margin-top: 200px; } .fade { width: 120px; height: 60px; background: #2f9e6a; transition: opacity 300ms ease; } .fade.on { opacity: 0.3; }
.bar { position: fixed; top: 0; left: 0; right: 0; height: 20px; background: #eee; }`,
		body: `<p class="note">A note</p><div class="fade"></div><div class="bar"></div>`,
	});
	const { tab, errors } = await open(url);
	try {
		const trace = await record(tab, async () => {
			await tab.evaluate(() => {
				document.querySelector(".note").style.color = "crimson";
				document.querySelector(".bar").style.background = "#ddd";
				document.querySelector(".fade").classList.add("on");
			});
			for (let step = 1; step <= 6; step += 1) {
				await tab.evaluate((y) => scrollTo(0, y), step * 100);
				await tab.waitForTimeout(40);
			}
		});
		assert.equal(trace.scroll.at(-1)[2], 600, "the page scrolled 600 px");
		assert.deepEqual(trace.scripted, [], "a colour set by a script, and the scroll, moved nothing");
		assert.equal(trace.elements.length, 1, "only the element that animated has a slot");
		const text = traceText(trace);
		assert.match(text, /CSS transition of opacity.*\n.*\n {4}as it played: opacity 1 → 0\.3/, text);
		assert.doesNotMatch(text, /edge|moved by a script|moved otherwise/, text);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("a hover in and out is one transition run twice; the review opens on the page as it was, not hovered", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("hover", {
		style: `.cta { display: inline-block; margin: 120px 0 0 120px; padding: 16px 28px; background: rgb(0, 0, 255); color: #fff; transition: background-color 300ms linear; } .cta:hover { background: rgb(255, 0, 0); }`,
		body: `<a class="cta" href="#">Book</a>`,
	});
	const { tab, errors } = await open(url);
	try {
		await tab.mouse.move(5, 5);
		const box = await tab.locator(".cta").boundingBox();
		const trace = await record(tab, async () => {
			await tab.mouse.move(box.x + 20, box.y + 10);
			await tab.waitForTimeout(450);
			await tab.mouse.move(5, 5);
		});
		assert.equal(trace.animations.length, 1, "one record for the transition of background-color");
		const [hover] = trace.animations;
		assert.equal(hover.runs?.length, 1, "its way back is a run of it");
		assert.ok(hover.runs[0].start > hover.start + 300, JSON.stringify(hover));
		assert.match(traceText(trace), /CSS transition of background-color: 300 ms.*\n.*\n {4}again \d\.\d\d–\d\.\d\d s/);

		const colour = () => tab.evaluate(() => getComputedStyle(document.querySelector(".cta")).backgroundColor);
		await tab.evaluate(() => {
			window.opened = window.review(window.last.trace, window.last.live);
		});
		await tab.evaluate(() => window.opened.seek(0));
		assert.equal(await colour(), "rgb(0, 0, 255)", "at 0 s, as it was before the hover");
		await tab.evaluate((at) => window.opened.seek(at), hover.start + 150);
		assert.match(await colour(), /^rgb\((1[0-4]\d|1[5-9]\d|[5-9]\d), 0, (1[0-9]\d|[5-9]\d)\)$/, "halfway into the hover, between the two");
		await tab.evaluate((at) => window.opened.seek(at), hover.runs[0].start - 20);
		assert.equal(await colour(), "rgb(255, 0, 0)", "hovered, before its way back");
		await tab.evaluate(() => window.opened.seek(1e6));
		assert.equal(await colour(), "rgb(0, 0, 255)", "and back at the end");
		// Two clips on its lane, one for each time it went.
		assert.equal(await tab.evaluate(() => document.querySelector("[data-kit]").shadowRoot.querySelectorAll(".clip.css-transition").length), 2);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("a loop playing again as recording starts is the page's background, not new motion", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("loop", {
		style: `.spin { width: 40px; height: 40px; background: #7c4dbd; }`,
		body: `<div class="spin"></div>`,
		script: `window.loop = document.querySelector(".spin").animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 1000, iterations: Infinity });`,
	});
	const { tab, errors } = await open(url);
	try {
		await tab.waitForTimeout(600);
		// As a review lets the page go on as it closes, and Record again begins at once: held a while, then played
		// again just as recording starts, before the browser has given it a start time again.
		await tab.evaluate(() => window.loop.pause());
		await tab.waitForTimeout(200);
		await tab.evaluate(() => {
			window.loop.play();
			window.recorder.start();
		});
		await tab.waitForTimeout(400);
		const trace = await tab.evaluate(() => window.recorder.stop().trace);
		const [loop] = trace.animations;
		assert.ok(loop.start < -400, `started before the recording (${loop.start})`);
		assert.ok(isBackgroundLoop(loop, settledAt(trace)));
		assert.match(traceText(trace), /Looping all through, from before the recording/);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("from the page's start: an element whose animation was over before recording began is read as a script moves it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("early", {
		style: `.badge { width: 80px; height: 30px; background: #2563eb; animation: pop 200ms ease-out; } @keyframes pop { from { opacity: 0 } to { opacity: 1 } }`,
		body: `<div class="badge"></div>`,
		// Before the recorder loads, as early.js does before the page's scripts: what animates, noted frame by frame.
		script: `window.__contextpenEarly = { stacks: new WeakMap(), seen: new Map(), contexts: new WeakMap(), calls: 0, recording: false, held: null, ours: null };
const note = (now) => {
	const early = window.__contextpenEarly;
	if (!early.seen) return;
	for (const animation of document.getAnimations()) early.seen.set(animation, now);
	requestAnimationFrame(note);
};
requestAnimationFrame(note);
window.slide = () => {
	const badge = document.querySelector(".badge");
	const began = performance.now();
	const step = (now) => {
		const share = Math.min(1, (now - began) / 300);
		badge.style.transform = \`translateX(\${Math.round(share * 120)}px)\`;
		if (share < 1) requestAnimationFrame(step);
	};
	requestAnimationFrame(step);
};`,
	});
	const { tab, errors } = await open(url);
	try {
		// Its pop is over, and gone from the page's animations, before recording begins.
		await tab.waitForFunction(() => window.__contextpenEarly.seen.size > 0 && !document.querySelector(".badge").getAnimations().length);
		await tab.evaluate(() => window.recorder.start({ fromStart: true }));
		await tab.waitForTimeout(50);
		await tab.evaluate(() => window.slide());
		await tab.waitForTimeout(600);
		const trace = await tab.evaluate(() => window.recorder.stop().trace);
		const pop = trace.animations.find((animation) => animation.name === "pop");
		assert.ok(pop?.element, JSON.stringify(trace.animations));
		const badge = trace.elements.find((element) => element.id === pop.element);
		assert.ok(badge.samples.length > 2, `its frames as the script moved it (${badge.samples.length})`);
		assert.match(traceText(trace), /· the div \(css: \.badge\) — moved otherwise, by none of its animations \(a script, or its layout\): translateX 0 px → 120 px/);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("a busy page keeps slots for what animates, and says what its limits left out", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("busy", {
		style: `.dot { width: 4px; height: 4px; background: #c2722c; } .card { width: 60px; height: 20px; background: #3e63dd; } .card.on { animation: pop 300ms ease-out both; } @keyframes pop { from { transform: scale(.8) } to { transform: scale(1) } }`,
		body: `${'<div class="dot"></div>'.repeat(45)}${'<div class="card"></div>'.repeat(5)}<div class="many"></div>`,
		script: `const dots = document.querySelectorAll(".dot");
window.wiggle = () => {
	const step = (now) => {
		dots.forEach((dot, index) => (dot.style.transform = \`translateX(\${Math.round((now / 10 + index) % 50)}px)\`));
		if (window.wiggling) requestAnimationFrame(step);
	};
	window.wiggling = true;
	requestAnimationFrame(step);
};`,
	});
	const { tab, errors } = await open(url);
	try {
		const trace = await record(tab, async () => {
			await tab.evaluate(() => window.wiggle());
			await tab.waitForTimeout(300);
			await tab.evaluate(() => {
				document.querySelectorAll(".card").forEach((card) => card.classList.add("on"));
				const many = document.querySelector(".many");
				for (let index = 0; index < 210; index += 1) many.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 2000 });
			});
		});
		await tab.evaluate(() => (window.wiggling = false));
		const pops = trace.animations.filter((animation) => animation.name === "pop");
		assert.equal(pops.length, 5);
		assert.ok(pops.every((animation) => animation.element), "each card that animated has a slot for its frames");
		assert.equal(trace.scripted.length, 30, "the script's dots leave the last slots for what animates");
		assert.equal(trace.elements.length, 36);
		assert.ok(trace.dropped.elements >= 15, JSON.stringify(trace.dropped));
		assert.equal(trace.animations.length, 200);
		assert.equal(trace.dropped.animations, 15, "200 kept of the 5 pops and 210 more");
		assert.match(traceText(trace), /- The recording hit its limits, so some of what moved isn't in it: 15 more animations weren't kept; \d+ more elements moved without their frames being kept/);
		// Past its limit of elements, an animation's element is still named.
		const many = trace.animations.find((animation) => animation.kind === "web-animation");
		assert.ok(many.element || many.target?.selector, JSON.stringify(many));
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("reading the CSS that sets each transition keeps up with a page of many rules and many transitions", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const rules = Array.from({ length: 5000 }, (_, index) => `.r${index} .s${index % 97} > .t${index % 13}:not(.u${index % 7}) { color: rgb(${index % 255}, 0, 0); }`).join("\n");
	const url = page("rules", {
		style: `${rules}\n.item { width: 20px; height: 8px; margin: 2px; background: #2f9e6a; transition: transform 400ms ease; }\n.item.on { transform: translateX(40px); }`,
		body: '<div class="item"></div>'.repeat(60),
		// Each frame's work, timed: the recorder's look at the page is a frame callback (wrapped before it loads).
		script: `window.work = [];
const frame = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (callback) => frame((now) => {
	const began = performance.now();
	callback(now);
	window.work.push(performance.now() - began);
});
window.stagger = () => {
	const items = [...document.querySelectorAll(".item")];
	items.forEach((item, index) => setTimeout(() => item.classList.add("on"), Math.floor(index / 10) * 50));
};`,
	});
	const { tab, errors } = await open(url);
	try {
		const trace = await record(tab, () => tab.evaluate(() => window.stagger()), { settle: 900 });
		const work = await tab.evaluate(() => window.work);
		assert.equal(trace.animations.length, 60);
		assert.ok(trace.animations.every((animation) => animation.css?.rule?.selector === ".item"), "the rule that sets each, found");
		const worst = Math.max(...work);
		assert.ok(worst < 30, `the worst frame's work took ${Math.round(worst)} ms`);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("holding the page for a review gives its CSS animations back to the page's own play state", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("held", {
		style: `.spin, .ring { width: 40px; height: 40px; background: #7c4dbd; animation: spin 1s linear infinite; }
.spin.still { animation-play-state: paused; }
@keyframes spin { to { transform: rotate(360deg); } }`,
		body: `<div class="spin"></div><div class="ring"></div><x-dial></x-dial>`,
		// A component's animation, in its shadow root, where a rule in the page doesn't reach. Chrome lists only the
		// page's own animations in document.getAnimations(); here it stands in for a browser that lists those in
		// shadow roots too.
		script: `customElements.define("x-dial", class extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: "open" }).innerHTML = '<style>.hand { width: 30px; height: 4px; background: #333; animation: turn 2s linear infinite; } .hand.still { animation-play-state: paused; } @keyframes turn { to { transform: rotate(360deg); } }</style><div class="hand"></div>';
	}
});
const listed = document.getAnimations.bind(document);
document.getAnimations = () => [...listed(), ...document.querySelector("x-dial").shadowRoot.getAnimations()];
window.scripted = document.querySelector(".spin").animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 800, iterations: Infinity });
// A CSS animation a script paused and played again: its play state is the script's now, which a rule doesn't change.
window.ring = document.querySelector(".ring").getAnimations()[0];
window.ring.pause();
window.ring.play();`,
	});
	const { tab, errors } = await open(url);
	try {
		const states = () =>
			tab.evaluate(() => {
				const spin = document.querySelector(".spin");
				const dial = document.querySelector("x-dial").shadowRoot;
				const hand = dial.querySelector(".hand");
				return {
					css: spin.getAnimations().find((animation) => animation.animationName === "spin").playState,
					inShadow: hand.getAnimations()[0].playState,
					script: window.scripted.playState,
					played: window.ring.playState,
					marked: [spin, hand].filter((element) => element.hasAttribute("data-contextpen-review-held")).length,
					rules: document.querySelectorAll('style[data-contextpen="held"]').length + dial.adoptedStyleSheets.length,
				};
			});
		await tab.evaluate(() => (window.letGo = window.holdPage({ isOurs: () => false })));
		assert.deepEqual(
			await states(),
			{ css: "paused", inShadow: "paused", script: "paused", played: "paused", marked: 2, rules: 2 },
			"held: by a rule (in the page, and in the shadow root), and a script's, and the CSS animation a script played, paused"
		);
		// Held a while (the hold looks again as the page goes on): the one the rule can't hold stays held.
		await tab.waitForTimeout(400);
		assert.equal((await states()).played, "paused");
		await tab.evaluate(() => window.letGo());
		assert.deepEqual(await states(), { css: "running", inShadow: "running", script: "running", played: "running", marked: 0, rules: 0 }, "let go: nothing of the hold is left");
		// The page's own play state decides again: a class that pauses each (a hover, say) pauses it.
		await tab.evaluate(() => {
			document.querySelector(".spin").classList.add("still");
			document.querySelector("x-dial").shadowRoot.querySelector(".hand").classList.add("still");
		});
		const after = await states();
		assert.equal(after.css, "paused", "the page pauses its CSS animation after the review");
		assert.equal(after.inShadow, "paused", "and the one in its component");
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

/**
 * Boxes on a page, and a recording of them made up: three animations with keyframes, a box a script moved, a slow
 * frame and a scroll, each frame 16.7 ms apart; and an earlier recording of it to compare with.
 */
const MADE_UP = {
	style: `body { min-height: 3000px; } .box { width: 80px; height: 30px; margin: 8px; background: #2563eb; }`,
	body: `<div class="box a"></div><div class="box b"></div><div class="box c"></div><div class="box d"></div>`,
	script: `window.madeUp = () => {
	const frames = (move) => Array.from({ length: 30 }, (_, index) => [Math.round(index * 167) / 10, 0, move(index), 1, 0, 1, 28, 28 + index, 80, 30, 1]);
	const keyframes = [{ offset: 0, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", props: { transform: "translateY(20px)" } }, { offset: 1, easing: "linear", props: { transform: "none" } }];
	const animation = (element, name, start, duration) => ({ kind: "css-animation", name, element, start, end: start + duration, duration, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "linear", fill: "both", playbackRate: 1, keyframes, css: null, site: null });
	const trace = {
		version: 1, url: location.href, title: "Made up", fromStart: false, duration: 2000, sampledFrom: 0, reducedMotion: false,
		animations: [animation("e1", "pop", 100, 450), animation("e2", "slide", 400, 600), animation("e3", "fade", 900, 300)],
		scripted: ["e4"], loops: [], longFrames: [{ at: 700, duration: 80, scripts: [] }], shifts: [], scroll: [[0, 0, 0], [500, 0, 200]],
		elements: ["a", "b", "c", "d"].map((name, index) => ({ id: "e" + (index + 1), name: 'the box "' + name.toUpperCase() + '" in the section "Plans and prices, side by side"', selector: "." + name, tag: "div", classes: ["box", name], samples: frames((step) => (index === 3 ? step * 2 : 20 - step)) })),
	};
	const before = structuredClone(trace);
	before.animations[0].duration = 300;
	const live = {
		animations: trace.animations.map((one) => ({ element: document.querySelector(trace.elements.find((element) => element.id === one.element).selector) })),
		elements: new Map(trace.elements.map((element) => [element.id, document.querySelector(element.selector)])),
	};
	return { trace, live, others: [{ id: "r_before1", at: Date.now() - 60_000, duration: 2000, trace: before }] };
};
window.openMadeUp = (compare = true) => {
	const { trace, live, others } = window.madeUp();
	window.opened = window.review(trace, live, compare ? { others, versus: "r_before1" } : {});
};`,
};

/** A review holds the page's requestAnimationFrame callbacks, Playwright's polling among them: it polls on a timer. */
const POLL = { polling: 50 };

/** A box of the review's, on the screen: { left, top, right, bottom, width, height }. */
const boxIn = (tab, selector) =>
	tab.evaluate((one) => {
		const { left, top, right, bottom, width, height } = window.inReview(one).getBoundingClientRect();
		return { left, top, right, bottom, width, height };
	}, selector);
/** Whether a click at the middle of a control of the review's lands on it. */
const reachable = (tab, selector) =>
	tab.evaluate((one) => {
		const element = window.inReview(one);
		const box = element.getBoundingClientRect();
		const there = element.getRootNode().elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
		return box.right <= innerWidth && box.bottom <= innerHeight && (there === element || element.contains(there));
	}, selector);

test("the review fits a narrow window: ✕ and Record again in reach, the ruler inside the panel, the comparison one line", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("narrow", MADE_UP);
	for (const width of [1440, 900, 720, 600, 500]) {
		const { tab, errors } = await open(url, { width, height: 800 });
		try {
			await tab.evaluate(() => window.openMadeUp());
			await tab.waitForFunction(() => !window.inReview(".diff").hidden && !window.inReview(".versus").hidden, null, POLL);
			// Scrolled by the person: Follow shows, beside Compare.
			await tab.mouse.move(width / 2, 120);
			await tab.mouse.wheel(0, 120);
			await tab.waitForFunction(() => !window.inReview(".follow").hidden, null, POLL);
			const panel = await boxIn(tab, ".rec");
			assert.ok(await reachable(tab, ".close"), `${width}: ✕ can be clicked`);
			assert.ok(await reachable(tab, ".again"), `${width}: Record again can be clicked`);
			assert.ok(await reachable(tab, ".versus"), `${width}: Compare can be clicked`);
			assert.ok(await reachable(tab, ".follow"), `${width}: Follow can be clicked`);
			const ruler = await boxIn(tab, ".ruler");
			assert.ok(ruler.right <= panel.right && ruler.width > 200, `${width}: the ruler ends inside the panel (${ruler.right} ≤ ${panel.right})`);
			const diff = await boxIn(tab, ".diff");
			const body = await boxIn(tab, ".body");
			assert.ok(diff.height >= 24 && diff.height <= 36, `${width}: the comparison is one line (${diff.height} px)`);
			assert.ok(body.top >= diff.bottom - 0.5, `${width}: the lanes start below it`);
			assert.ok(await reachable(tab, ".add"), `${width}: Add can be clicked`);
			// The ruler's times have room for their words.
			const overlap = await tab.evaluate(() => {
				const boxes = [...window.inReview(".ruler").children].map((span) => span.getBoundingClientRect());
				return boxes.some((box, index) => index > 0 && box.left < boxes[index - 1].right);
			});
			assert.equal(overlap, false, `${width}: the ruler's times don't run into each other`);
		} finally {
			await tab.close();
		}
		assert.deepEqual(errors, []);
	}
});

/**
 * The header's controls as they show: each one's box, the words or sign it shows (the compare menu's sign where the
 * header is narrow, else the recording chosen), and whether a click at its middle lands on it. One with no width
 * shows nothing, and isn't among them.
 */
const headerControls = (tab) =>
	tab.evaluate(() =>
		[...window.inReview("header").children]
			.filter((child) => getComputedStyle(child).display !== "none" && child.getBoundingClientRect().width > 0)
			.map((child) => {
				const { left, right, top, bottom, width } = child.getBoundingClientRect();
				const there = child.getRootNode().elementFromPoint(left + width / 2, (top + bottom) / 2);
				const face = child.querySelector(".face");
				const menu = child.querySelector("select");
				const shows = face && getComputedStyle(face).display !== "none" ? face.textContent : menu ? (menu.selectedOptions[0]?.textContent ?? "") : child.innerText.trim();
				return { name: child.classList[0] ?? child.tagName.toLowerCase(), left, right, top, bottom, width, shows, reached: there === child || child.contains(there) };
			})
	);

test("on a phone, with Follow and Compare showing, the review's header keeps each control on its line, in reach, and saying what it is", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("phone", MADE_UP);
	// A short recording, and one as long as a person can make: its time is the widest the header shows.
	for (const [width, seconds] of [
		[390, 2],
		[390, 20],
		[360, 20],
		[320, 2],
		[320, 20],
	]) {
		const at = `${width} px, ${seconds} s`;
		const { tab, errors } = await open(url, { width, height: 760 });
		try {
			await tab.evaluate((ms) => {
				const { trace, live, others } = window.madeUp();
				trace.duration = ms;
				others[0].duration = ms;
				others[0].trace.duration = ms;
				window.opened = window.review(trace, live, { others, versus: "r_before1" });
			}, seconds * 1000);
			await tab.waitForFunction(() => !window.inReview(".diff").hidden && !window.inReview(".versus").hidden, null, POLL);
			await tab.mouse.move(width / 2, 120);
			await tab.mouse.wheel(0, 120);
			await tab.waitForFunction(() => !window.inReview(".follow").hidden, null, POLL);
			const head = await boxIn(tab, "header");
			const controls = await headerControls(tab);
			const names = controls.map((one) => one.name);
			for (const name of ["play", "speed", "time", "follow", "versus", "again", "close"]) assert.ok(names.includes(name), `${at}: ${name} shows (${names.join(", ")})`);
			for (const [index, one] of controls.entries()) {
				assert.ok(one.left >= head.left && one.right <= head.right - 4 && one.right <= width, `${at}: ${one.name} is inside the header and the screen (${one.left}–${one.right}, the header ${head.left}–${head.right})`);
				assert.ok(one.top >= head.top && one.bottom <= head.bottom, `${at}: ${one.name} is on the header's line`);
				assert.ok(index === 0 || one.left >= controls[index - 1].right - 0.5, `${at}: ${one.name} doesn't run into ${controls[index - 1]?.name}`);
				assert.ok(one.reached, `${at}: a click on ${one.name} reaches it`);
			}
			// None squeezed into an empty pill: each says what it is, in a word or a sign.
			const shown = Object.fromEntries(controls.map((one) => [one.name, one]));
			for (const name of ["play", "speed", "follow", "versus", "again", "close"]) assert.ok(shown[name].width >= 24 && shown[name].shows.trim(), `${at}: ${name} shows "${shown[name].shows}" in ${shown[name].width} px`);
			assert.match(shown.follow.shows, /^Follow( scroll| the recording's scroll)?$/, at);
			assert.ok(shown.versus.shows === "vs" || shown.versus.width >= 60, `${at}: the compare menu says "${shown.versus.shows}" in ${shown.versus.width} px`);
			assert.match(shown.again.shows, /^(Record again|Again|↻)$/, at);
			assert.match(shown.time.shows, /^\d+\.\d\d( s)?( \/ \d+\.\d\d s)?$/, at);
			// Named in full all the same, for a screen reader, and the time read whole.
			const named = await tab.evaluate(() => ({
				follow: window.inReview(".follow").getAttribute("aria-label"),
				compare: window.inReview(".versus select").getAttribute("aria-label"),
				again: window.inReview(".again").getAttribute("aria-label"),
				close: window.inReview(".close").getAttribute("aria-label"),
				time: window.inReview(".time").textContent,
			}));
			assert.deepEqual(named, { follow: "Follow the recording's scroll", compare: "Compare with another recording", again: "Record again", close: "Close the recording", time: `0.00 s / ${seconds}.00 s` });
			// The compare menu, a sign or not, takes the keys' focus after Follow and shows it, and still chooses.
			await tab.evaluate(() => window.inReview(".follow").focus());
			await tab.keyboard.press("Tab");
			const focus = await tab.evaluate(() => {
				const menu = window.inReview(".versus select");
				const face = window.inReview(".versus .face");
				const shows = getComputedStyle(face).display === "none" ? menu : face;
				return { menu: document.querySelector("[data-kit]").shadowRoot.activeElement === menu, ring: getComputedStyle(shows).outlineStyle };
			});
			assert.deepEqual(focus, { menu: true, ring: "solid" }, `${at}: the compare menu has the focus, and shows it`);
			await tab.locator(".rec .versus select").selectOption("");
			await tab.waitForFunction(() => window.inReview(".diff").hidden, null, POLL);
			// Follow again: it goes, and what's left still fits.
			await tab.evaluate(() => window.inReview(".follow").click());
			const after = await headerControls(tab);
			assert.ok(!after.some((one) => one.name === "follow") && after.every((one) => one.right <= head.right - 4), `${at}: ${JSON.stringify(after.map((one) => [one.name, Math.round(one.right)]))}`);
			await tab.evaluate(() => window.opened.close());
		} finally {
			await tab.close();
		}
		assert.deepEqual(errors, []);
	}
});

/** A page too short to scroll: a box near its top, and one low down, under where the review's panel sits. */
const SHORT_PAGE = {
	style: `.box { width: 80px; height: 30px; margin: 8px; background: #2563eb; } .low { position: absolute; left: 20px; top: 640px; margin: 0; }`,
	body: `<div class="box top"></div><div class="box low"></div>`,
	script: `window.openAt = (scrolledTo) => {
	const keyframes = [{ offset: 0, easing: "ease", props: { transform: "translateX(40px)" } }, { offset: 1, easing: "ease", props: { transform: "translateX(0px)" } }];
	const animation = (element, name, start) => ({ kind: "css-animation", name, element, start, end: start + 400, duration: 400, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "linear", fill: "none", playbackRate: 1, keyframes, css: null, site: null });
	const names = { e1: "top", e2: "low" };
	const trace = {
		version: 1, url: location.href, title: "Short", fromStart: false, duration: 2000, sampledFrom: 0, reducedMotion: false,
		animations: [animation("e1", "in", 100), animation("e2", "rise", 600)],
		scripted: [], loops: [], longFrames: [], shifts: [], scroll: [[0, 0, scrolledTo]],
		elements: Object.entries(names).map(([id, name]) => ({ id, name: 'the box "' + name + '"', selector: "." + name, tag: "div", classes: ["box", name], samples: [] })),
	};
	const live = {
		animations: trace.animations.map((one) => ({ element: document.querySelector("." + names[one.element]) })),
		elements: new Map(Object.entries(names).map(([id, name]) => [id, document.querySelector("." + name)])),
	};
	window.opened = window.review(trace, live);
};`,
};
/** The same boxes on a page long enough to scroll. */
const LONG_PAGE = { ...SHORT_PAGE, style: `${SHORT_PAGE.style} body { min-height: 3000px; }` };

test("Follow shows only once the person has moved the page: a wheel, a swipe or a key that scrolls nothing leaves it following the recording", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	/**
	 * A finger drawn down the screen (dy > 0) or up it, as a touch screen sends it: the page scrolls as it would. It
	 * comes to rest before it lifts, so the page doesn't glide on after.
	 */
	const swipe = async (tab, dy) => {
		const client = await tab.context().newCDPSession(tab);
		const from = dy > 0 ? 80 : 280;
		const at = (y) => ({ touchPoints: [{ x: 500, y }] });
		await client.send("Input.dispatchTouchEvent", { type: "touchStart", ...at(from) });
		for (let step = 1; step <= 10; step += 1) await client.send("Input.dispatchTouchEvent", { type: "touchMove", ...at(from + (dy * step) / 10) });
		await tab.waitForTimeout(150);
		await client.send("Input.dispatchTouchEvent", { type: "touchMove", ...at(from + dy) });
		await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		await client.detach();
	};
	/** Where the page is, and whether Follow shows, once a scroll that's coming (a smooth one, a flick's glide) is in. */
	const settled = async (tab) => {
		await tab.waitForTimeout(400);
		return tab.evaluate(() => ({ y: Math.round(scrollY), follows: !window.inReview(".follow").hidden }));
	};
	const chooseLow = (tab) => tab.evaluate(() => window.inReview(".clip[title^='rise']").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

	{
		const { tab, errors } = await open(page("short", SHORT_PAGE), { width: 1000, height: 700 }, { hasTouch: true });
		try {
			await tab.evaluate(() => window.openAt(0));
			await tab.mouse.move(500, 120);
			await tab.mouse.wheel(0, 400);
			assert.deepEqual(await settled(tab), { y: 0, follows: false }, "a wheel on a page too short to scroll");
			await swipe(tab, -200);
			assert.deepEqual(await settled(tab), { y: 0, follows: false }, "a swipe on it");
			await tab.keyboard.press("PageDown");
			await tab.keyboard.press("ArrowDown");
			assert.deepEqual(await settled(tab), { y: 0, follows: false }, "the keys that scroll a page");
			// Chosen, the box under the panel can't be brought nearer: the page stays as the recording had it.
			await chooseLow(tab);
			assert.deepEqual(await settled(tab), { y: 0, follows: false }, "choosing what the page can't bring nearer");
			await tab.evaluate(() => window.opened.close());
		} finally {
			await tab.close();
		}
		assert.deepEqual(errors, []);
	}

	const { tab, errors } = await open(page("ended", LONG_PAGE), { width: 1000, height: 700 }, { hasTouch: true });
	try {
		const end = await tab.evaluate(() => document.documentElement.scrollHeight - innerHeight);
		await tab.evaluate((y) => window.openAt(y), end);
		assert.equal(await tab.evaluate(() => Math.round(scrollY)), end, "the page as the recording had it: at its end");
		await tab.mouse.move(500, 120);
		await tab.mouse.wheel(0, 400);
		assert.deepEqual(await settled(tab), { y: end, follows: false }, "a wheel on past its end");
		await swipe(tab, -200);
		assert.deepEqual(await settled(tab), { y: end, follows: false }, "a swipe on past its end");
		await tab.keyboard.press("ArrowDown");
		assert.deepEqual(await settled(tab), { y: end, follows: false }, "a key on past its end");
		// Back up the page, it moves, and Follow offers the recording's scroll back: by a wheel, a swipe or a key alike.
		const follow = async () => {
			await tab.evaluate(() => window.inReview(".follow").click());
			assert.deepEqual(await settled(tab), { y: end, follows: false }, "following the recording's scroll again");
		};
		await tab.mouse.wheel(0, -300);
		assert.deepEqual(await settled(tab), { y: end - 300, follows: true }, "a wheel back up the page");
		await follow();
		await swipe(tab, 200);
		const swiped = await settled(tab);
		assert.ok(swiped.y < end - 50 && swiped.follows, `a swipe back up the page (${JSON.stringify(swiped)})`);
		await follow();
		await tab.evaluate(() => document.activeElement.blur());
		await tab.keyboard.press("ArrowUp");
		const keyed = await settled(tab);
		assert.ok(keyed.y < end && keyed.follows, `a key back up the page (${JSON.stringify(keyed)})`);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("the review's keys: Space plays and pauses, arrows step a frame (⇧ 100 ms), Home and End; not while typing, nor on a page that keeps its keys", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { tab, errors } = await open(page("keys", MADE_UP));
	try {
		await tab.evaluate(() => window.openMadeUp(false));
		const time = () => tab.evaluate(() => window.inReview(".time").textContent.split(" / ")[0]);
		const playing = () => tab.evaluate(() => window.inReview(".play").getAttribute("aria-label") === "Pause");
		assert.equal(await tab.evaluate(() => document.querySelector("[data-kit]").shadowRoot.activeElement?.className), "play", "Play has the focus");
		await tab.keyboard.press("Space");
		assert.equal(await playing(), true, "Space plays, once (the focused Play isn't pressed by it as well)");
		await tab.waitForTimeout(150);
		await tab.keyboard.press("Space");
		assert.equal(await playing(), false, "and pauses");
		assert.equal(await tab.evaluate(() => scrollY), 0, "the page didn't scroll");
		assert.equal(await tab.evaluate(() => window.inReview(".follow").hidden), true, "nor is Space taken for the person scrolling");
		await tab.keyboard.press("Home");
		assert.equal(await time(), "0.00 s");
		await tab.keyboard.press("ArrowRight");
		assert.equal(await time(), "0.02 s", "a frame on");
		await tab.keyboard.press("Shift+ArrowRight");
		assert.equal(await time(), "0.12 s", "100 ms on");
		await tab.keyboard.press("ArrowLeft");
		assert.equal(await time(), "0.10 s", "a frame back");
		await tab.keyboard.press("End");
		assert.equal(await time(), "2.00 s");
		await tab.keyboard.press(",");
		assert.equal(await time(), "1.98 s");
		await tab.keyboard.press("Home");
		await tab.keyboard.press("k");
		assert.equal(await playing(), true, "K plays");
		await tab.keyboard.press("k");
		assert.equal(await playing(), false);

		// Typing a comment: its keys are the comment's. Empty, the box gives way to Space and the arrows.
		await tab.evaluate(() => window.inReview("input").focus());
		await tab.keyboard.type("a k, b");
		assert.equal(await tab.evaluate(() => window.inReview("input").value), "a k, b");
		assert.equal(await playing(), false, "typing doesn't play");
		await tab.evaluate(() => (window.inReview("input").value = ""));
		await tab.keyboard.press("Space");
		assert.equal(await playing(), true, "the empty comment box gives way to Space");
		await tab.keyboard.press("Space");

		// A clip with the focus is chosen by Space, as a button is pressed.
		await tab.evaluate(() => window.inReview(".clip.css-animation").focus());
		await tab.keyboard.press("Space");
		assert.equal(await playing(), false);
		assert.match(await tab.evaluate(() => window.inReview(".what").textContent), /box "A".*pop · 450 ms/);

		// A page that keeps its keys (a game) keeps these too.
		await tab.evaluate(() => {
			window.contextpen = { keys: false };
			document.activeElement.blur();
			window.inReview("input").blur();
		});
		await tab.keyboard.press("Space");
		assert.equal(await playing(), false, "Space is the page's");
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("the easing card stays in sight: above the panel where it fits, beside it in a short wide window, scrolling in a short narrow one; Esc closes it", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("easing", MADE_UP);
	for (const [width, height, beside] of [
		[1100, 900, false],
		[1100, 600, true],
		[600, 560, false],
	]) {
		const { tab, errors } = await open(url, { width, height });
		try {
			await tab.evaluate(() => window.openMadeUp(false));
			await tab.evaluate(() => window.inReview(".clip.css-animation").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			await tab.waitForFunction(() => window.inReview(".ease"), null, POLL);
			// The panel makes room for it beside, sliding over.
			await tab.waitForFunction(() => !window.inReview(".rec").getAnimations().length, null, POLL);
			const card = await boxIn(tab, ".ease");
			const panel = await boxIn(tab, ".rec");
			assert.equal(await tab.evaluate(() => window.inReview(".ease").classList.contains("beside")), beside, `${width}×${height}: beside the panel, or not`);
			assert.ok(card.top >= 0 && card.bottom <= height, `${width}×${height}: all of the card is on the screen (${card.top}–${card.bottom})`);
			assert.ok(await reachable(tab, ".ease .x"), `${width}×${height}: its ✕ can be clicked`);
			if (beside) assert.ok(card.left >= panel.right && card.right <= width, `${width}×${height}: beside the panel, which made room (${panel.right} ≤ ${card.left})`);
			else assert.ok(card.bottom <= panel.top, `${width}×${height}: above the panel`);
			// What doesn't fit scrolls, its header kept in sight.
			const scrolls = await tab.evaluate(() => {
				const ease = window.inReview(".ease");
				ease.scrollTop = 1000;
				const header = ease.querySelector("header").getBoundingClientRect();
				return { scrolls: ease.scrollHeight > ease.clientHeight + 1, header: header.top >= ease.getBoundingClientRect().top - 1 };
			});
			if (width === 600) assert.ok(scrolls.scrolls, "a short narrow window: the card scrolls");
			assert.ok(scrolls.header, `${width}×${height}: its header stays in sight`);
			// Esc in the card closes it; the panel has its room back, and the comment box the focus.
			await tab.evaluate(() => window.inReview(".ease .try-now").focus());
			await tab.keyboard.press("Escape");
			assert.equal(await tab.evaluate(() => Boolean(window.inReview(".ease"))), false, `${width}×${height}: Esc closed the card`);
			assert.equal(await tab.evaluate(() => window.inReview(".rec").classList.contains("ease-beside")), false);
			assert.equal(await tab.evaluate(() => document.querySelector("[data-kit]").shadowRoot.activeElement?.tagName), "INPUT");
			// The kit's Esc goes to the review: what's chosen first, then nothing (and the kit closes it).
			assert.equal(await tab.evaluate(() => window.opened.dismiss()), true);
			assert.equal(await tab.evaluate(() => window.inReview(".what").textContent), "Select a stretch or an animation, or draw on the page at this moment");
			assert.equal(await tab.evaluate(() => window.opened.dismiss()), false);
		} finally {
			await tab.close();
		}
		assert.deepEqual(errors, []);
	}
	// A window made taller: the card goes back above the panel.
	const { tab, errors } = await open(url, { width: 1100, height: 600 });
	try {
		await tab.evaluate(() => window.openMadeUp(false));
		await tab.evaluate(() => window.inReview(".clip.css-animation").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		await tab.waitForFunction(() => window.inReview(".ease")?.classList.contains("beside"), null, POLL);
		await tab.setViewportSize({ width: 1100, height: 1000 });
		await tab.waitForFunction(() => !window.inReview(".ease").classList.contains("beside"), null, POLL);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("what a script moved has a clip to choose, by pointer or keys, and a comment on it names the element", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("scripted", {
		style: `.mover { width: 60px; height: 30px; background: #c2722c; }`,
		body: `<div class="mover"></div>`,
		script: `window.slide = () => {
	const mover = document.querySelector(".mover");
	const began = performance.now();
	const step = (now) => {
		const share = Math.min(1, (now - began) / 400);
		mover.style.transform = \`translateX(\${Math.round(share * 160)}px)\`;
		if (share < 1) requestAnimationFrame(step);
	};
	requestAnimationFrame(step);
};`,
	});
	const { tab, errors } = await open(url);
	try {
		const trace = await record(tab, () => tab.evaluate(() => window.slide()), { settle: 600 });
		assert.equal(trace.scripted.length, 1, JSON.stringify(trace.scripted));
		await tab.evaluate(() => (window.opened = window.review(window.last.trace, window.last.live)));
		const clip = await tab.evaluate(() => {
			const one = window.inReview(".clip.script");
			return { tabIndex: one.tabIndex, role: one.getAttribute("role"), title: one.title };
		});
		assert.deepEqual({ tabIndex: clip.tabIndex, role: clip.role }, { tabIndex: 0, role: "button" });
		assert.match(clip.title, /^the div: moved by a script, \d\.\d\d s–\d\.\d\d s/);
		// Chosen by a click: its stretch, said by its element.
		await tab.locator(".clip.script").click();
		assert.match(await tab.evaluate(() => window.inReview(".what").textContent), /^the div · moved by a script · \d\.\d\d s–\d\.\d\d s$/);
		assert.equal(await tab.evaluate(() => window.inReview(".clip.script").classList.contains("chosen")), true);
		await tab.locator(".rec input").fill("ease this to a stop");
		await tab.locator(".rec input").press("Enter");
		await tab.waitForFunction(() => window.added.length === 1, null, POLL);
		const [mark] = await tab.evaluate(() => window.added);
		const element = trace.elements.find((one) => one.id === trace.scripted[0]);
		assert.equal(mark.recording.selector, element.selector, "the mark names the element, so its words are its own");
		assert.deepEqual(mark.targets, [{ selector: element.selector }]);
		assert.match(mark.reading, /^commented on how a script moved the div \(\d\.\d\d s–\d\.\d\d s of the recording\)$/);
		// And by the keyboard.
		await tab.evaluate(() => window.inReview(".clip.script").focus());
		await tab.keyboard.press("Enter");
		assert.equal(await tab.evaluate(() => window.inReview(".clip.script").classList.contains("chosen")), true);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

/** Where the review is in its recording, as it says it. */
const timeIn = (tab) => tab.evaluate(() => window.inReview(".time").textContent.split(" / ")[0]);

test("a review's pins are buttons that stay as they are while their marks do, keep the focus, and go to their mark's moment", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { tab, errors } = await open(page("pins", MADE_UP));
	try {
		await tab.evaluate(() => {
			window.openMadeUp(false);
			const at = (n, more) => ({ mark: { id: `m_${n}`, n, author: "person", status: "pending", note: "", reading: "", ...more } });
			window.marks = [
				at(1, { note: "too fast here", reading: "a ring round the box", recording: { id: "r_test01", at: 700 } }),
				at(2, { author: "claude", status: "resolved", reading: "eased the slide", recording: { id: "r_test01", from: 1200, to: 1500 } }),
				at(3, { note: "another recording's", recording: { id: "r_other", at: 100 } }),
			];
		});
		await tab.waitForFunction(() => document.querySelector("[data-kit]").shadowRoot.querySelectorAll(".pin").length === 2, null, POLL);
		const pins = await tab.evaluate(() =>
			[...document.querySelector("[data-kit]").shadowRoot.querySelectorAll(".pin")].map((pin) => ({ tag: pin.tagName, type: pin.type, label: pin.getAttribute("aria-label"), text: pin.textContent, title: pin.title }))
		);
		assert.deepEqual(pins, [
			{ tag: "BUTTON", type: "button", label: "Mark 1: too fast here", text: "1", title: "Mark 1: too fast here" },
			{ tag: "BUTTON", type: "button", label: "Mark 2, resolved: eased the slide", text: "✓", title: "Mark 2, resolved: eased the slide" },
		]);
		// The same pin, look after look at the marks: its title can be read, and the focus stays on it.
		await tab.evaluate(() => {
			window.firstPin = window.inReview(".pin");
			window.firstPin.focus();
		});
		await tab.waitForTimeout(1500);
		assert.equal(await tab.evaluate(() => window.inReview(".pin") === window.firstPin && window.firstPin.isConnected), true, "not made again");
		assert.equal(await tab.evaluate(() => document.querySelector("[data-kit]").shadowRoot.activeElement === window.firstPin), true, "the focus stays on it");
		// Enter goes to its moment; Space to the other's, where its stretch begins; a click too, choosing no stretch.
		await tab.keyboard.press("Enter");
		assert.equal(await timeIn(tab), "0.70 s");
		await tab.evaluate(() => window.inReview(".pin.claude").focus());
		await tab.keyboard.press("Space");
		assert.equal(await timeIn(tab), "1.20 s");
		assert.equal(await tab.evaluate(() => window.inReview(".play").getAttribute("aria-label")), "Play", "Space on a pin doesn't play");
		await tab.locator(".rec .pin").first().click();
		assert.equal(await timeIn(tab), "0.70 s");
		assert.equal(await tab.evaluate(() => window.inReview(".selection").hidden), true, "a click on a pin isn't a stretch chosen");
		// A mark changed changes its pin; a mark gone takes its pin.
		await tab.evaluate(() => {
			window.marks[1].mark.reading = "made it springier";
			window.marks.splice(0, 1);
		});
		await tab.waitForFunction(() => document.querySelector("[data-kit]").shadowRoot.querySelectorAll(".pin").length === 1, null, POLL);
		await tab.waitForFunction(() => window.inReview(".pin").getAttribute("aria-label") === "Mark 2, resolved: made it springier", null, POLL);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("what's chosen is said in text whatever the page's names hold; a comment is taken whole however the person goes on", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { tab, errors } = await open(page("comment", MADE_UP));
	try {
		const odd = 'the box "<b>A</b><img src=x onerror=window.pwned=1>"';
		await tab.evaluate((name) => {
			const { trace, live, others } = window.madeUp();
			trace.elements[0].name = name;
			others[0].trace.elements[0].name = name;
			window.opened = window.review(trace, live, { others, versus: "r_before1" });
		}, odd);
		await tab.waitForFunction(() => !window.inReview(".diff").hidden, null, POLL);
		await tab.evaluate(() => window.inReview(".clip.css-animation").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		const said = await tab.evaluate(() => {
			const what = window.inReview(".what");
			const diff = window.inReview(".diff");
			return {
				text: what.textContent,
				title: what.title,
				bold: [...what.children].map((child) => `${child.tagName}:${child.textContent}`),
				diffBold: [...diff.children].map((child) => `${child.tagName}:${child.textContent}`),
				diff: diff.textContent,
			};
		});
		assert.deepEqual(said.bold, [`B:${odd.slice(0, 39)}…`], "the name as its words, in bold, cut short");
		assert.equal(said.text, `${odd.slice(0, 39)}… · pop · 450 ms · 0.10 s–0.55 s`);
		assert.equal(said.title, `${odd} · pop · 450 ms · 0.10 s–0.55 s`, "all of it in its title");
		assert.equal(said.diffBold.length, 1);
		assert.match(said.diffBold[0], /^B:Since .+:$/);
		assert.ok(said.diff.includes("<img src=x"), said.diff);
		await tab.waitForTimeout(100);
		assert.equal(await tab.evaluate(() => Boolean(window.pwned)), false, "no markup of the page's ran");

		// The mark takes a while to arrive; meanwhile the person lets go of what's chosen and writes the next comment.
		await tab.evaluate(() => (window.addDelay = 500));
		await tab.locator(".rec form input").fill("slower, please");
		await tab.locator(".rec form input").press("Control+Enter");
		assert.equal(await tab.evaluate(() => window.inReview("form input").value), "", "taken at once");
		assert.equal(await tab.evaluate(() => window.inReview(".what").textContent), "Select a stretch or an animation, or draw on the page at this moment");
		await tab.locator(".rec form input").press("Escape");
		await tab.locator(".rec form input").pressSequentially("and the next");
		await tab.waitForFunction(() => window.sent.length === 1, null, POLL);
		const [mark] = await tab.evaluate(() => window.added);
		assert.equal(mark.note, "slower, please");
		assert.deepEqual([mark.recording.from, mark.recording.to, mark.recording.selector], [100, 550, ".a"]);
		assert.deepEqual(await tab.evaluate(() => window.sent), ["m1"], "sent, as ⌘↵ asked");
		assert.equal(await tab.evaluate(() => window.inReview("form input").value), "and the next", "the next comment is left as it's written");
		// A second Enter at once makes no second mark.
		await tab.evaluate(() => window.inReview(".clip.css-animation").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		await tab.locator(".rec form input").press("Enter");
		await tab.locator(".rec form input").press("Enter");
		await tab.waitForTimeout(800);
		assert.equal(await tab.evaluate(() => window.added.length), 2);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

/** Boxes far apart on a long page, and a recording of each moving, made while the page was at its top. */
const FAR_PAGE = {
	style: `body { min-height: 4000px; } .box { width: 80px; height: 30px; margin: 8px; background: #2563eb; } .far { margin-top: 2400px; } .toast { position: fixed; left: 20px; bottom: 0; transform: translateY(100%); }`,
	body: `<div class="box near"></div><div class="box far"></div><div class="box toast"></div>`,
	script: `window.openFar = () => {
	const keyframes = [{ offset: 0, easing: "ease", props: { transform: "translateX(40px)" } }, { offset: 1, easing: "ease", props: { transform: "translateX(0px)" } }];
	const animation = (element, name, start) => ({ kind: "css-animation", name, element, start, end: start + 400, duration: 400, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "linear", fill: "none", playbackRate: 1, keyframes, css: null, site: null });
	const names = { e1: "near", e2: "far", e3: "toast" };
	const trace = {
		version: 1, url: location.href, title: "Far", fromStart: false, duration: 2000, sampledFrom: 0, reducedMotion: false,
		animations: [animation("e1", "in", 100), animation("e2", "rise", 600), animation("e3", "peek", 1200)],
		scripted: [], loops: [], longFrames: [], shifts: [], scroll: [[0, 0, 0], [1900, 0, 0]],
		elements: Object.entries(names).map(([id, name]) => ({ id, name: 'the box "' + name + '"', selector: "." + name, tag: "div", classes: ["box", name], samples: [] })),
	};
	const live = {
		animations: trace.animations.map((one) => ({ element: document.querySelector("." + names[one.element]) })),
		elements: new Map(Object.entries(names).map(([id, name]) => [id, document.querySelector("." + name)])),
	};
	window.opened = window.review(trace, live);
};
window.choose = (name) => window.inReview(".clip[title^='" + name + "']").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));`,
};

test("choosing what moved out of sight scrolls to it, and the page stays there, not the recording's scroll, until Follow", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { tab, errors } = await open(page("far", FAR_PAGE), { width: 1000, height: 800 });
	try {
		await tab.evaluate(() => window.openFar());
		const follows = () => tab.evaluate(() => window.inReview(".follow").hidden === false);
		// In sight already: nothing scrolls.
		await tab.evaluate(() => window.choose("in"));
		assert.equal(await tab.evaluate(() => scrollY), 0);
		assert.equal(await follows(), false);
		// Fixed to the screen (a toast below its bottom edge, under the panel): scrolling wouldn't bring it, so it isn't.
		await tab.evaluate(() => window.choose("peek"));
		await tab.waitForTimeout(300);
		assert.equal(await tab.evaluate(() => scrollY), 0);
		assert.equal(await follows(), false, "the page still follows the recording's scroll");
		// Far down the page: scrolled to, and the page stays there as the recording is stepped through and played.
		await tab.evaluate(() => window.choose("rise"));
		assert.equal(await follows(), true, "Follow offers the recording's scroll back");
		// Smoothly: until it comes to rest.
		const there = await tab.evaluate(
			() =>
				new Promise((done) => {
					let last = -1;
					const settled = () => (scrollY > 0 && Math.abs(scrollY - last) < 0.5 ? done(scrollY) : ((last = scrollY), setTimeout(settled, 150)));
					settled();
				})
		);
		const far = await tab.evaluate(() => {
			const box = document.querySelector(".far").getBoundingClientRect();
			return { top: box.top, bottom: box.bottom, panel: window.inReview(".rec").getBoundingClientRect().top };
		});
		assert.ok(far.top >= 0 && far.bottom <= far.panel, `in sight above the panel (${JSON.stringify(far)})`);
		await tab.keyboard.press("ArrowRight");
		await tab.evaluate(() => window.opened.seek(900));
		await tab.waitForTimeout(200);
		assert.equal(await tab.evaluate(() => scrollY), there, "not taken back to the top by the next moment shown");
		// Follow: the page scrolls as it was recorded again.
		await tab.evaluate(() => window.inReview(".follow").click());
		assert.equal(await tab.evaluate(() => scrollY), 0);
		assert.equal(await follows(), false);
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

/**
 * A drawer with a card in it, and a box apart, all in a page that shimmers without end and sticks as it scrolls, and a
 * recording of them made up: the drawer slides in (and a script nudges it later), the card in it changes colour, and
 * the box (which had no slot for its frames, so no element kept with the recording) is nudged at the end.
 */
const NESTED_PAGE = {
	style: `.drawer { width: 260px; padding: 12px; background: #eee; } .card { padding: 12px; background: #fff; } .max { width: 80px; margin-top: 20px; padding: 8px; background: #2563eb; color: #fff; }`,
	body: `<main class="page"><aside class="drawer"><div class="card"><a class="link" href="#">Close</a></div></aside><div class="max"><span class="inner">Max</span></div></main>`,
	script: `window.openNested = () => {
	const transition = (element, name, start, end, from, to) => ({ kind: "css-transition", name, element, start, end, duration: end - start, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "linear", fill: "backwards", playbackRate: 1, keyframes: [{ offset: 0, easing: "linear", props: from }, { offset: 1, easing: "linear", props: to }], css: null, site: null });
	const trace = {
		version: 1, url: location.href, title: "Nested", fromStart: false, duration: 2000, sampledFrom: 0, reducedMotion: false,
		animations: [
			transition("e1", "transform", 100, 400, { transform: "translateX(240px)" }, { transform: "none" }),
			transition("e2", "background-color", 1000, 1300, { backgroundColor: "rgb(255, 255, 255)" }, { backgroundColor: "rgb(255, 230, 0)" }),
			{ ...transition(null, "transform", 1500, 1900, { transform: "translateX(0px)" }, { transform: "translateX(40px)" }), target: { name: 'the box "Max"', selector: ".max", tag: "div", classes: ["max"] } },
			{ ...transition("e3", "shimmer", -600, null, { backgroundColor: "rgb(250, 250, 250)" }, { backgroundColor: "rgb(240, 240, 255)" }), kind: "css-animation", duration: 3000, iterations: "infinite" },
		],
		scripted: [], loops: [], longFrames: [], shifts: [], scroll: [],
		elements: [
			// Nudged by a script at 1.6 s, as well as its slide.
			{ id: "e1", name: "the drawer", selector: ".drawer", tag: "aside", classes: ["drawer"], samples: [[0, 0, 0, 1, 0, 1, 20, 20, 284, 60, 1], [1590, 2, 0, 1, 0, 1, 22, 20, 284, 60, 1], [1610, 6, 0, 1, 0, 1, 26, 20, 284, 60, 1]] },
			{ id: "e2", name: "the card", selector: ".card", tag: "div", classes: ["card"], samples: [] },
			// It sticks as the page scrolls (at 1.45 s): where it is on the page changes, and it doesn't move.
			{ id: "e3", name: "the main", selector: ".page", tag: "main", classes: ["page"], sticky: true, samples: [[0, 0, 0, 1, 0, 1, 0, 0, 1000, 600, 1], [1440, 0, 0, 1, 0, 1, 0, 100, 1000, 600, 1], [1460, 0, 0, 1, 0, 1, 0, 200, 1000, 600, 1]] },
		],
	};
	// As the kit finds the elements of a recording opened again from the hub: by their selectors, and none for the box.
	const live = {
		animations: [{ element: document.querySelector(".drawer") }, { element: document.querySelector(".card") }, { element: null }, { element: document.querySelector(".page") }],
		elements: new Map([["e1", document.querySelector(".drawer")], ["e2", document.querySelector(".card")], ["e3", document.querySelector(".page")]]),
	};
	window.opened = window.review(trace, live);
};
/** What a stroke drawn on an element now is on, as the review tells the kit. */
window.drawnOn = (selector) => window.moment({ anchor: document.querySelector(selector), targets: [{ selector }] }).recording.selector;`,
};

test("a stroke drawn while reviewing is on what moved then: the nearest recorded element that moved, and one with no slot is found by its selector", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { tab, errors } = await open(page("nested", NESTED_PAGE));
	try {
		await tab.evaluate(() => window.openNested());
		const at = async (ms, selector) => {
			await tab.evaluate((one) => window.opened.seek(one), ms);
			return tab.evaluate((one) => window.drawnOn(one), selector);
		};
		assert.equal(await at(200, ".link"), ".drawer", "the drawer sliding, not the card in it, still then");
		assert.equal(await at(1100, ".link"), ".card", "the card changing colour");
		assert.equal(await at(1450, ".link"), ".card", "nothing moving then but the page's endless shimmer, and the page scrolling: the nearest the recording names");
		assert.equal(await at(1600, ".link"), ".drawer", "the drawer a script nudged, by its frames");
		assert.equal(await at(1700, ".inner"), ".max", "the box with no slot, by its selector");
		// And its animation plays on it, found by its selector as well.
		await tab.evaluate(() => window.opened.seek(1700));
		assert.equal(await tab.evaluate(() => getComputedStyle(document.querySelector(".max")).transform), "matrix(1, 0, 0, 1, 20, 0)");
		await tab.evaluate(() => window.opened.close());
		assert.equal(await tab.evaluate(() => getComputedStyle(document.querySelector(".max")).transform), "none", "and stops as the review closes");
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("compared with another recording, each run of a transition has its ghost, and its easing card the same run as it went then", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("runs", {
		style: `.cta { width: 120px; height: 40px; margin: 40px; background: #2563eb; }`,
		body: `<div class="cta"></div>`,
		script: `window.openRuns = () => {
	const keys = (from, to) => [{ offset: 0, easing: "ease", props: { transform: \`translateX(\${from}px)\` } }, { offset: 1, easing: "ease", props: { transform: \`translateX(\${to}px)\` } }];
	const frames = (way) => Array.from({ length: 41 }, (_, index) => {
		const at = index * 20;
		return [at, way(at), 0, 1, 0, 1, 40 + way(at), 40, 120, 40, 1];
	});
	const recording = (way) => ({
		version: 1, url: location.href, title: "Runs", fromStart: false, duration: 1000, sampledFrom: 0, reducedMotion: false,
		animations: [{ kind: "css-transition", name: "transform", element: "e1", start: 100, end: 400, duration: 300, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "ease", fill: "backwards", playbackRate: 1, keyframes: keys(0, 90), css: null, site: null, runs: [{ start: 500, end: 800, duration: 300, delay: 0, easing: "ease", keyframes: keys(90, 0) }] }],
		scripted: [], loops: [], longFrames: [], shifts: [], scroll: [],
		elements: [{ id: "e1", name: "the button", selector: ".cta", tag: "div", classes: ["cta"], samples: frames(way) }],
	});
	// Now: in at a steady pace and back the same. Before: in the same, and back past where it ends first.
	const now = recording((at) => (at < 100 ? 0 : at <= 400 ? (at - 100) * 0.3 : at < 500 ? 90 : at <= 800 ? 90 - (at - 500) * 0.3 : 0));
	const before = recording((at) => (at < 100 ? 0 : at <= 400 ? (at - 100) * 0.3 : at < 500 ? 90 : at <= 700 ? 90 - (at - 500) * 0.55 : at <= 800 ? -20 + (at - 700) * 0.2 : 0));
	const element = document.querySelector(".cta");
	window.opened = window.review(now, { animations: [{ element }], elements: new Map([["e1", element]]) }, { others: [{ id: "r_before1", at: Date.now() - 60_000, duration: 1000, trace: before }], versus: "r_before1" });
};`,
	});
	const { tab, errors } = await open(url);
	try {
		await tab.evaluate(() => window.openRuns());
		await tab.waitForFunction(() => !window.inReview(".diff").hidden, null, POLL);
		assert.equal(await tab.evaluate(() => window.inReview(".lanes").querySelectorAll(".clip.ghost").length), 2, "a ghost for each time it went then");
		const before = async (run) => {
			await tab.evaluate((one) => window.inReview(`.clip[data-run="${one}"]`).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), run);
			await tab.waitForFunction(() => window.inReview(".ease path.before")?.getAttribute("d"), null, POLL);
			return tab.evaluate(() => window.inReview(".ease path.before").getAttribute("d"));
		};
		const goingIn = await before(0);
		const goingBack = await before(1);
		assert.notEqual(goingBack, goingIn, "the way back then, beside the way back now");
		await tab.evaluate(() => window.opened.close());
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("a film over a canvas the review can't paint into: the kit is told it's covered, and its Recorded pill keeps inside what shows of the canvas", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("covered", {
		style: `body { min-height: 3000px; } #scene { display: block; width: 400px; height: 200px; }`,
		body: `<canvas id="scene" width="400" height="200"></canvas>`,
		// Drawn from before the recorder loads: the review doesn't know its context, so its film shows over it.
		script: `const canvas = document.getElementById("scene");
const context = canvas.getContext("2d");
let frame = 0;
const draw = () => {
	context.fillStyle = \`rgb(\${(frame * 5) % 255}, 90, 160)\`;
	context.fillRect(0, 0, canvas.width, canvas.height);
	frame += 1;
	requestAnimationFrame(draw);
};
draw();`,
	});
	const { tab, errors } = await open(url, { width: 1000, height: 700 });
	try {
		const film = await tab.evaluate(async () => {
			const type = ["video/webm;codecs=vp8", "video/webm"].find((one) => MediaRecorder.isTypeSupported(one));
			if (!type) return null;
			const canvas = document.getElementById("scene");
			const stream = canvas.captureStream(30);
			const recorder = new MediaRecorder(stream, { mimeType: type });
			const chunks = [];
			recorder.ondataavailable = (event) => chunks.push(event.data);
			recorder.start(100);
			await new Promise((done) => setTimeout(done, 900));
			await new Promise((done) => {
				recorder.onstop = done;
				recorder.stop();
			});
			for (const track of stream.getTracks()) track.stop();
			return URL.createObjectURL(new Blob(chunks, { type }));
		});
		if (!film) return t.skip("this Chrome can't record WebM");
		await tab.evaluate((url) => {
			const canvas = document.getElementById("scene");
			const trace = {
				version: 1, url: location.href, title: "Covered", fromStart: false, duration: 1000, sampledFrom: 0, reducedMotion: false,
				animations: [], scripted: [], loops: [], longFrames: [], shifts: [], scroll: [], elements: [],
				films: [{ id: "c1", kind: "canvas", name: 'the canvas "Scene"', selector: "#scene", width: 400, height: 200, startAt: 0, endAt: 900 }],
			};
			window.opened = window.review(trace, { animations: [], elements: new Map() }, { films: [{ id: "c1", url, canvas }] });
		}, film);
		await tab.waitForFunction(() => document.getElementById("scene").style.opacity === "0", null, POLL);
		assert.deepEqual(await tab.evaluate(() => window.covers), [["scene", true]], "the kit is told the canvas is covered");
		const boxes = () =>
			tab.evaluate(() => {
				const tag = document.querySelector('span[data-contextpen="film"]');
				const of = (element) => {
					const { left, top, right, bottom } = element.getBoundingClientRect();
					return { left, top, right, bottom };
				};
				return { shown: tag.style.display !== "none", tag: of(tag), canvas: of(document.getElementById("scene")) };
			});
		const inside = ({ tag, canvas }) => tag.left >= canvas.left + 7.5 && tag.right <= canvas.right - 7.5 && tag.top >= canvas.top + 7.5 && tag.bottom <= canvas.bottom - 7.5;
		await tab.waitForFunction(() => document.querySelector('span[data-contextpen="film"]')?.style.display === "block", null, POLL);
		const atTop = await boxes();
		assert.ok(inside(atTop) && atTop.tag.top >= 0, `at its canvas's top right (${JSON.stringify(atTop)})`);
		assert.ok(atTop.canvas.right - atTop.tag.right < 9, "at the right");
		// Scrolled out of sight: the pill goes with it, not left at the top of the screen.
		await tab.evaluate(() => scrollTo(0, 1200));
		await tab.waitForFunction(() => document.querySelector('span[data-contextpen="film"]').style.display === "none", null, POLL);
		// Partly in sight: the pill keeps to the top of the screen, inside what shows of the canvas, then goes with its
		// bottom edge.
		await tab.evaluate(() => scrollTo(0, 20 + 120));
		await tab.waitForFunction(() => document.querySelector('span[data-contextpen="film"]').style.display === "block", null, POLL);
		await tab.waitForTimeout(100);
		const part = await boxes();
		assert.ok(part.tag.top >= 7.5 && part.tag.top <= 8.5 && part.tag.bottom <= part.canvas.bottom - 7.5, `kept to the top of the screen (${JSON.stringify(part)})`);
		await tab.evaluate(() => scrollTo(0, 20 + 200 - 24));
		await tab.waitForTimeout(150);
		const leaving = await boxes();
		assert.ok(leaving.tag.bottom <= leaving.canvas.bottom - 7.5 && leaving.tag.top < 8, `going with its bottom edge (${JSON.stringify(leaving)})`);
		await tab.evaluate(() => window.opened.close());
		assert.deepEqual(await tab.evaluate(() => window.covers), [["scene", true], ["scene", false]], "and that it isn't, as the review closes");
		assert.equal(await tab.evaluate(() => document.getElementById("scene").style.opacity), "");
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("a canvas's film reads across a change of size; a broken one costs no waits; one whose recorder stopped by itself is kept", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("film", {
		body: `<canvas id="scene" width="640" height="360" style="width: 640px; height: 360px"></canvas>`,
		script: `const canvas = document.getElementById("scene");
const context = canvas.getContext("2d");
let frame = 0;
const draw = () => {
	context.fillStyle = \`rgb(\${(frame * 3) % 255}, 120, 200)\`;
	context.fillRect(0, 0, canvas.width, canvas.height);
	context.fillStyle = "#fff";
	context.fillRect((frame * 4) % canvas.width, 40, 60, 60);
	frame += 1;
	requestAnimationFrame(draw);
};
draw();
window.sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Films the canvas for a while, changing its size halfway; gives the film and when its size changed. */
window.filmAcross = async () => {
	const films = window.film.createCanvasFilm({ isOurs: () => false, describe: () => ({ human: "the canvas", selector: "#scene" }) });
	const t0 = performance.now();
	canvas.width = 640;
	canvas.height = 360;
	films.start({ t0 });
	await window.sleep(900);
	const resizedAt = performance.now() - t0;
	canvas.width = 800;
	canvas.height = 450;
	await window.sleep(900);
	const [one] = await films.stop();
	const url = URL.createObjectURL(one.blob);
	const opened = await window.film.openFilm(url, one.startAt);
	const sizes = [];
	for (const at of [one.startAt + 50, resizedAt - 200, resizedAt + 300, one.endAt - 60]) sizes.push((await opened.seek(at)) ? \`\${opened.video.videoWidth}×\${opened.video.videoHeight}\` : "unread");
	opened.close();
	return { type: one.type, startAt: one.startAt, endAt: one.endAt, resizedAt, sizes, url };
};`,
	});
	const { tab, errors } = await open(url, { width: 900, height: 600 });
	try {
		await tab.evaluate(async (base) => (window.film = await import(`${base}/web/canvas-film.js`)), origin(scripts));
		if (!(await tab.evaluate(() => MediaRecorder.isTypeSupported("video/mp4;codecs=avc3")))) return t.skip("this Chrome can't record H.264 as avc3");

		// H.264 as avc3 carries its settings in the stream: the frames after the change of size read, at their size.
		const across = await tab.evaluate(() => window.filmAcross());
		assert.match(across.type, /avc3/, "an opaque canvas is filmed as avc3");
		assert.deepEqual(across.sizes, ["640×360", "640×360", "800×450", "800×450"]);
		const strip = await tab.evaluate(async ({ url: film, startAt, resizedAt, endAt }) => Boolean(await window.film.filmPicture({ url: film, startAt, times: [startAt + 50, resizedAt + 300, endAt - 60], title: "across" })), across);
		assert.ok(strip, "a strip across the change of size");

		// Where only avc1 can be made, the film ends where the size changed: what it has reads.
		const fixed = await tab.evaluate(async () => {
			const real = MediaRecorder.isTypeSupported.bind(MediaRecorder);
			MediaRecorder.isTypeSupported = (type) => !type.includes("avc3") && real(type);
			try {
				return await window.filmAcross();
			} finally {
				MediaRecorder.isTypeSupported = real;
			}
		});
		assert.match(fixed.type, /^video\/mp4(;codecs=avc1)?$/);
		assert.ok(fixed.endAt >= fixed.resizedAt - 1 && fixed.endAt <= fixed.resizedAt + 60, `it ends at the change of size (${fixed.endAt} for ${fixed.resizedAt})`);
		assert.ok(!fixed.sizes.includes("unread"), JSON.stringify(fixed.sizes));

		// A film that breaks partway (avc1 made across a change of size, as before): no wait for each frame it can't
		// read, the frames before the break kept.
		const broken = await tab.evaluate(async () => {
			const stream = canvas.captureStream(60);
			const recorder = new MediaRecorder(stream, { mimeType: "video/mp4;codecs=avc1" });
			const chunks = [];
			recorder.ondataavailable = (event) => chunks.push(event.data);
			canvas.width = 640;
			canvas.height = 360;
			recorder.start(250);
			await window.sleep(700);
			canvas.width = 800;
			canvas.height = 450;
			await window.sleep(700);
			await new Promise((done) => {
				recorder.onstop = done;
				recorder.stop();
			});
			for (const track of stream.getTracks()) track.stop();
			const film = URL.createObjectURL(new Blob(chunks, { type: "video/mp4" }));
			const began = performance.now();
			const picture = await window.film.filmPicture({ url: film, startAt: 0, times: [100, 300, 500, 900, 1100, 1300], title: "broken" });
			const took = performance.now() - began;
			const garbage = URL.createObjectURL(new Blob(["not a film"], { type: "video/mp4" }));
			const opening = performance.now();
			const opened = await window.film.openFilm(garbage, 0);
			return { picture: Boolean(picture), took, unopened: opened === null, opening: performance.now() - opening };
		});
		assert.ok(broken.picture, "the frames before the break are kept");
		assert.ok(broken.took < 3000, `no wait for each frame past the break (${Math.round(broken.took)} ms)`);
		assert.ok(broken.unopened && broken.opening < 3000, `a file that isn't a film fails at once (${Math.round(broken.opening)} ms)`);

		// The page ends the canvas's stream: its recorder stops by itself, and Stop still finishes, the film kept.
		const ended = await tab.evaluate(async () => {
			const streams = [];
			const capture = HTMLCanvasElement.prototype.captureStream;
			HTMLCanvasElement.prototype.captureStream = function (...args) {
				const stream = capture.apply(this, args);
				streams.push(stream);
				return stream;
			};
			try {
				canvas.width = 640;
				canvas.height = 360;
				const films = window.film.createCanvasFilm({ isOurs: () => false, describe: () => ({ human: "the canvas", selector: "#scene" }) });
				films.start({ t0: performance.now() });
				await window.sleep(700);
				for (const stream of streams) for (const track of stream.getTracks()) track.stop();
				await window.sleep(300);
				const kept = await Promise.race([films.stop(), window.sleep(8000).then(() => "hung")]);
				return kept === "hung" ? kept : kept.map((one) => one.blob.size > 0);
			} finally {
				HTMLCanvasElement.prototype.captureStream = capture;
			}
		});
		assert.deepEqual(ended, [true]);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

/** Waits for a check to come true, as a page or the hub catches up. */
const until = async (check, what, ms = 8_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail(`Timed out waiting for ${what}`);
};

const DRAWER_PAGE = {
	"index.html": `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Drawer</title><link rel="stylesheet" href="drawer.css"></head>
<body>
<main>
<h1>Pricing</h1>
<button class="toggle">Open drawer</button>
<aside class="drawer"><a href="#" class="close">Close</a><p>Your plan</p></aside>
</main>
<script src="drawer.js"></script>
</body>
</html>
`,
	"drawer.css": `body { font: 16px system-ui; margin: 40px; }
.drawer { position: fixed; right: 0; top: 0; bottom: 0; width: 240px; padding: 12px; box-sizing: border-box; background: #f4f4f4; transform: translateX(100%); transition: transform 300ms ease-in; }
.drawer.open { transform: none; }
.close { display: inline-block; padding: 4px 8px; }
`,
	"drawer.js": `document.querySelector(".toggle").addEventListener("click", () => document.querySelector(".drawer").classList.toggle("open"));
`,
};

test("a mark drawn on an element while reviewing carries what it did then, named as the recording names it", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const port = 47_000 + Math.floor(Math.random() * 900);
	const hubUrl = `http://127.0.0.1:${port}`;
	const call = async (path, body) => {
		const response = await fetch(`${hubUrl}${path}`, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
		return response.json();
	};
	const hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(port), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: join(HOME, "data"), HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	const folder = join(HOME, "project", "drawer");
	mkdirSync(folder, { recursive: true });
	for (const [name, text] of Object.entries(DRAWER_PAGE)) writeFileSync(join(folder, name), text);
	const tab = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	const errors = [];
	tab.on("pageerror", (error) => errors.push(error.message));
	try {
		await until(async () => (await fetch(`${hubUrl}/api/health`).catch(() => null))?.ok, "the hub to start");
		const board = await call("/api/boards", { target: folder, cwd: join(HOME, "project") });
		await tab.goto(board.open);
		await tab.locator(".dock").waitFor();
		await until(async () => (await call("/api/boards?all=1")).boards.find((one) => one.id === board.id)?.connected, "the page to join its board");

		// The person records, opens the drawer, and stops: the recording opens for review.
		await tab.evaluate(() => window.__contextpen.record());
		await tab.waitForTimeout(150);
		await tab.locator("button.toggle").click();
		await tab.waitForTimeout(500);
		const id = await tab.evaluate(() => window.__contextpen.stopRecording());
		await tab.locator(".rec").waitFor();
		const { trace } = await call(`/api/recordings/${id}`);
		const slide = trace.animations.find((animation) => animation.kind === "css-transition");
		assert.equal(trace.elements.find((element) => element.id === slide.element).selector, ".drawer");

		// Partway into the drawer's slide, a ring round its Close link: a mark on the drawer at that moment.
		await tab.evaluate(([recording, at]) => window.__contextpen.openRecording(recording, null, { at }), [id, slide.start + 150]);
		const link = await tab.locator(".drawer .close").boundingBox();
		assert.ok(link.x < 1100 - link.width, `the link shows (${JSON.stringify(link)})`);
		const middle = { x: link.x + link.width / 2, y: link.y + link.height / 2 };
		const ring = Array.from({ length: 40 }, (_, i) => ({ x: middle.x + 34 * Math.cos((i / 39) * Math.PI * 2.1), y: middle.y + 18 * Math.sin((i / 39) * Math.PI * 2.1) }));
		const drawn = await tab.evaluate((points) => window.__contextpen.stroke(points, "pen"), ring);
		assert.equal(drawn.recording.id, id);
		assert.equal(drawn.recording.selector, ".drawer", "named as the recording names the drawer, not by the kit's path to the link");
		let words = "";
		await until(async () => {
			words = (await call(`/api/marks?board=${board.id}`)).marks.find((mark) => mark.id === drawn.id)?.inRecording ?? "";
			return Boolean(words);
		}, "the mark to reach the hub");
		assert.match(words, /CSS transition of transform/, words);
		assert.doesNotMatch(words, /nothing moved then/, words);
	} finally {
		await tab.close();
		if (hub.exitCode === null && hub.signalCode === null) {
			const exited = once(hub, "exit");
			hub.kill();
			await exited;
		}
	}
	assert.deepEqual(errors, []);
});

/**
 * A hub of its own for a test, with a data folder of its own: its address, a way to call it, where it keeps what it
 * keeps, and how to stop it.
 */
const startHub = async (name) => {
	const port = 48_100 + Math.floor(Math.random() * 700);
	const url = `http://127.0.0.1:${port}`;
	const data = join(HOME, name, "data");
	const hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(port), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: data, HOME: join(HOME, name, "user") },
		stdio: "ignore",
	});
	const stop = async () => {
		if (hub.exitCode !== null || hub.signalCode !== null) return;
		const exited = once(hub, "exit");
		hub.kill();
		await exited;
	};
	const call = async (path, body) => {
		const response = await fetch(`${url}${path}`, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
		const type = response.headers.get("content-type") ?? "";
		return { status: response.status, data: type.includes("json") ? await response.json() : await response.text() };
	};
	try {
		await until(async () => (await fetch(`${url}/api/health`).catch(() => null))?.ok, "the hub to start");
	} catch (error) {
		await stop();
		throw error;
	}
	return { url, data, call, stop };
};

/** The lists of a trace that hold a null where something should be: none, in one that's sound. */
const holesIn = (trace) =>
	Object.entries({
		animations: trace.animations,
		elements: trace.elements,
		frames: trace.elements.flatMap((element) => element?.samples ?? [null]),
		objects: trace.three?.objects ?? [],
		"objects' frames": (trace.three?.objects ?? []).flatMap((object) => object?.samples ?? [null]),
		clips: trace.three?.clips ?? [],
	})
		.filter(([, list]) => !Array.isArray(list) || list.some((one) => one === null || one === undefined))
		.map(([name]) => name);

test("a recording at the recorder's limits is kept whole and reads back, as data and in words; what's in the wrong shape is left out and said, in one kept before too", { timeout: 60_000 }, async () => {
	const hub = await startHub("limits");
	try {
		const { data: board } = await hub.call("/api/boards", { target: "demo", cwd: join(HOME, "limits", "project") });
		const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;
		// A three.js scene as three-scene.js keeps it at its most: 40 objects that moved, 900 frames each of where it
		// was, how it was turned and its size.
		const objects = Array.from({ length: 40 }, (_, index) => ({
			id: `Cube${index}`,
			kind: "mesh",
			name: `Cube${index}`,
			detail: `in Rig; material Paint; at x ${index}, y 0.5, z -3`,
			canvas: "canvas",
			samples: Array.from({ length: 900 }, (_, frame) => [
				round(frame * 22.2, 1),
				round(Math.sin(frame / 40 + index) * 120),
				round(Math.cos(frame / 55) * 80),
				round(index - frame / 9),
				round(frame * 0.7 - 180, 1),
				round(Math.sin(frame / 30) * 179.9, 1),
				round(index * 4.5, 1),
				round(1 + frame / 900),
				1,
				round(1.5 - frame / 1800),
			]),
		}));
		// And the page's elements as the recorder keeps them at its most: 12,000 frames between 40 of them.
		const elements = Array.from({ length: 40 }, (_, index) => ({
			id: `e${index + 1}`,
			name: `the card ${index + 1}`,
			selector: `main > .card:nth-of-type(${index + 1})`,
			path: `body > main:nth-child(1) > div:nth-child(${index + 1})`,
			sticky: false,
			samples: Array.from({ length: 300 }, (_, frame) => [round(frame * 66.6, 1), round(frame * 1.25, 2), round(-frame / 3, 2), 1, 0, round(frame / 300), 24.5 + index, round(180.5 + frame * 0.4, 1), 320.5, 180.5, 1]),
		}));
		const trace = {
			version: 1,
			url: "http://localhost:5173/scene",
			title: "Scene",
			fromStart: false,
			duration: 20_000,
			sampledFrom: 0,
			reducedMotion: false,
			animations: [],
			scripted: elements.map((element) => element.id),
			loops: [],
			longFrames: [],
			shifts: [],
			scroll: [],
			elements,
			three: { objects, clips: [] },
			films: [],
		};
		// More values than the hub once kept of a recording (400,000): the scene's frames alone are 396,000 of them.
		assert.equal(objects.length * 900 * 11, 396_000);
		assert.ok(Buffer.byteLength(JSON.stringify(trace)) > 2.5 * 1024 * 1024, "a big one");
		const stored = await hub.call("/api/recordings", { board: board.id, trace });
		assert.equal(stored.status, 200, JSON.stringify(stored.data));
		const kept = await hub.call(`/api/recordings/${stored.data.id}`);
		assert.equal(kept.status, 200);
		assert.deepEqual(holesIn(kept.data.trace), []);
		assert.deepEqual(
			kept.data.trace.three.objects.map((object) => object.samples.length),
			objects.map(() => 900)
		);
		// Every object and every frame of each, as sent, and every element's: compared as text, as lists this long
		// aren't worth spelling out where they differ.
		assert.ok(JSON.stringify(kept.data.trace.three) === JSON.stringify(trace.three), "the scene isn't as it was sent");
		assert.ok(JSON.stringify(kept.data.trace.elements) === JSON.stringify(trace.elements), "the elements aren't as they were sent");
		assert.equal(kept.data.trace.dropped, undefined, "nothing is said to be missing");
		// Claude's read of it, in short and with all of it.
		for (const query of ["format=text", "format=text&all=1"]) {
			const words = await hub.call(`/api/recordings/${stored.data.id}?${query}`);
			assert.equal(words.status, 200, String(words.data).slice(0, 300));
			assert.match(words.data, /the three\.js mesh Cube0 \(in Rig; material Paint; at x 0, y 0\.5, z -3\) \[thing:Cube0\] — moved: position x/);
			assert.match(words.data, /the card 40 \(css: main > \.card:nth-of-type\(40\)\) — moved by a script/);
			assert.doesNotMatch(words.data, /kept whole|hit its limits/);
		}

		// What a page sends in the wrong shape (a null where an object or a frame should be) is left out whole, and
		// the recording says so: never kept with the gap in it.
		const gaps = structuredClone({ ...trace, elements: elements.slice(0, 2), scripted: ["e1", "e2"], three: { objects: objects.slice(0, 3), clips: [] } });
		gaps.three.objects.push(null);
		gaps.three.objects[1].samples.length = 5;
		gaps.three.objects[1].samples.push(null, null);
		gaps.three.objects[2].samples = [gaps.three.objects[2].samples[0], null];
		gaps.elements[0].samples.push(null);
		const sent = await hub.call("/api/recordings", { board: board.id, trace: gaps });
		assert.equal(sent.status, 200, JSON.stringify(sent.data));
		const mended = (await hub.call(`/api/recordings/${sent.data.id}`)).data.trace;
		assert.deepEqual(holesIn(mended), []);
		assert.deepEqual(
			mended.three.objects.map((object) => [object.id, object.samples.length]),
			[
				["Cube0", 900],
				["Cube1", 5],
			]
		);
		// The null object, Cube1's two frames, Cube2's frame and Cube2 (one frame left says nothing), the card's frame.
		assert.deepEqual(mended.dropped, { damaged: 6 });
		const said = await hub.call(`/api/recordings/${sent.data.id}?format=text`);
		assert.equal(said.status, 200);
		assert.match(said.data, /\n- 6 parts of the recording weren't kept whole and are left out, so some of what moved isn't here: record again to have all of it\.$/);

		// One kept before recordings were kept whole, as the hub left it when it cut it for its size: nulls where the
		// last objects and their frames were. It reads as what's left of it.
		const old = structuredClone({ ...trace, elements: [null, null], three: { objects: [...objects.slice(0, 2), { ...objects[2], samples: [...objects[2].samples.slice(0, 40), null, null, null] }, null, null], clips: [] } });
		writeFileSync(join(hub.data, "recordings", "r_keptbefore1.json"), JSON.stringify({ id: "r_keptbefore1", board: board.id, at: Date.now() - 60_000, by: "person", trace: old }));
		const older = await hub.call("/api/recordings/r_keptbefore1");
		assert.equal(older.status, 200);
		assert.deepEqual(holesIn(older.data.trace), []);
		assert.deepEqual(
			older.data.trace.three.objects.map((object) => object.samples.length),
			[900, 900, 40]
		);
		const read = await hub.call("/api/recordings/r_keptbefore1?format=text");
		assert.equal(read.status, 200, String(read.data).slice(0, 300));
		assert.match(read.data, /the three\.js mesh Cube2 /);
		assert.match(read.data, /7 parts of the recording weren't kept whole/);
		// And compared with, as Claude's next recording of the page is: no failure there either.
		const again = await hub.call("/api/recordings", { board: board.id, trace: { ...trace, elements: [], scripted: [], three: { objects: objects.slice(0, 1), clips: [] } } });
		assert.equal(again.status, 200, JSON.stringify(again.data));
	} finally {
		await hub.stop();
	}
});

/** The page's own requestAnimationFrame loop, counted: `window.framesIn(ms)` says how many frames it drew in a while. */
const FRAME_LOOP = `window.frames = 0;
const loop = () => { window.frames += 1; requestAnimationFrame(loop); };
requestAnimationFrame(loop);
window.framesIn = async (ms) => { const from = window.frames; await new Promise((done) => setTimeout(done, ms)); return window.frames - from; };`;
/** How many frames the page's own loop draws in a while, once one that was on its way when asked has landed. */
const pageFrames = async (tab, ms = 300) => {
	await tab.waitForTimeout(100);
	return tab.evaluate((wait) => window.framesIn(wait), ms);
};
/** As an error-monitoring SDK (Sentry) or zone.js does: every frame the page asks for goes through a function of its own. */
const WRAP_FRAMES = `(() => { const original = window.requestAnimationFrame; window.requestAnimationFrame = function (callback) { return original.call(this, function wrapped(time) { return callback(time); }); }; })();`;

test("a review of a recording with gaps in it opens on what's left; one that fails as it opens gives the page back, and throws on", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("gaps", {
		style: `.box { width: 80px; height: 40px; background: #2563eb; transition: transform 300ms ease-out; } .box.on { transform: translateX(200px); }
.spin { width: 30px; height: 30px; margin-top: 20px; background: #f59e0b; animation: spin 2s linear infinite; } @keyframes spin { to { rotate: 360deg } }`,
		body: `<div class="box"></div><div class="spin"></div>`,
		script: FRAME_LOOP,
	});
	const { tab, errors } = await open(url);
	try {
		const trace = await record(tab, async () => {
			await tab.evaluate(() => document.querySelector(".box").classList.add("on"));
			await tab.waitForTimeout(500);
		});
		assert.ok(trace.animations.some((animation) => animation.kind === "css-transition"), JSON.stringify(trace.animations));

		// As a hub that cut it for its size left one: nulls where objects, frames and lists were.
		const shown = await tab.evaluate(() => {
			const cut = structuredClone(window.last.trace);
			cut.three = {
				objects: [
					{ id: "Door", kind: "mesh", name: "Door", detail: "", canvas: null, samples: [[0, 0, 0, 0, 0, 0, 0, 1, 1, 1], [200, 1, 0, 0, 0, 0, 0, 1, 1, 1], null] },
					{ id: "Ball", kind: "mesh", name: "Ball", detail: "", canvas: null, samples: [null, null] },
					null,
				],
				clips: [null],
			};
			cut.elements[0].samples.push(null);
			cut.elements.push(null);
			cut.animations.push(null);
			cut.longFrames = null;
			delete cut.scripted;
			window.opened = window.review(cut, window.last.live);
			return { panel: Boolean(window.inReview(".rec")), meta: window.inReview(".meta").textContent, title: window.inReview(".meta").title, moved: window.inReview(".lanes").querySelectorAll(".clip.three-moved").length };
		});
		assert.equal(shown.panel, true);
		assert.match(shown.meta, /1 3D object moved/);
		assert.match(shown.meta, / · not whole$/);
		assert.match(shown.title, /^The recording wasn't kept whole: 10 parts of it are left out, so some of what moved isn't here\. Record again to have all of it\.$/);
		assert.equal(shown.moved, 1, "the Door has its clip");
		// It's a review like any other: the page waits, and it plays.
		assert.equal(await pageFrames(tab), 0, "the page's own frames wait");
		await tab.evaluate(() => window.inReview(".play").click());
		await tab.waitForFunction(() => parseFloat(window.inReview(".time .now").textContent) >= 0.15, null, { polling: 100, timeout: 8_000 });
		await tab.evaluate(() => window.opened.close());
		assert.ok((await pageFrames(tab)) > 5, "closed, the page runs");

		// Past the hold and the panel, something the review needs can't be made: it throws, with the page given back.
		const failed = await tab.evaluate(async () => {
			const Observer = window.ResizeObserver;
			window.ResizeObserver = class {
				constructor() {
					throw new Error("no observer here");
				}
			};
			let threw = null;
			try {
				window.review(window.last.trace, window.last.live);
			} catch (error) {
				threw = error.message;
			}
			window.ResizeObserver = Observer;
			const wheel = new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true });
			document.body.dispatchEvent(wheel);
			return {
				threw,
				panels: [...document.querySelectorAll("[data-kit]")].filter((host) => host.shadowRoot.querySelector(".rec")).length,
				frames: await window.framesIn(300),
				spin: document.querySelector(".spin").getAnimations()[0].playState,
				held: document.querySelectorAll("[data-contextpen-review-held]").length,
				wheelTaken: wheel.defaultPrevented,
				moment: window.moment,
			};
		});
		assert.deepEqual({ ...failed, frames: failed.frames > 5 }, { threw: "no observer here", panels: 0, frames: true, spin: "running", held: 0, wheelTaken: false, moment: null });

		// What isn't a recording at all is turned down before anything is taken.
		const refused = await tab.evaluate(async () => {
			let threw = null;
			try {
				window.review({ version: 1, duration: "long", animations: null }, window.last.live);
			} catch (error) {
				threw = error.message;
			}
			return { threw, frames: await window.framesIn(300) };
		});
		assert.equal(refused.threw, "That isn't a recording.");
		assert.ok(refused.frames > 5);

		// And the next review opens as ever.
		const next = await tab.evaluate(() => {
			const panels = () => [...document.querySelectorAll("[data-kit]")].filter((host) => host.shadowRoot.querySelector(".rec")).length;
			const opened = window.review(window.last.trace, window.last.live);
			const open = panels();
			opened.close();
			return [open, panels()];
		});
		assert.deepEqual(next, [1, 0]);
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

test("on a page that wraps requestAnimationFrame for itself after the kit loaded, the review plays: only the page's own frames wait", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const url = page("wrapped", {
		style: `.box { width: 80px; height: 40px; background: #2563eb; transition: transform 600ms ease-out; } .box.on { transform: translateX(200px); }`,
		body: `<div class="box"></div>`,
		script: FRAME_LOOP,
	});
	const { tab, errors } = await open(url);
	try {
		await tab.evaluate(WRAP_FRAMES);
		assert.ok((await pageFrames(tab)) > 5, "the page's loop runs, by way of its own function");
		const trace = await record(tab, async () => {
			await tab.evaluate(() => document.querySelector(".box").classList.add("on"));
			await tab.waitForTimeout(800);
		});
		assert.ok(trace.duration > 700, String(trace.duration));
		await tab.evaluate(() => {
			window.opened = window.review(window.last.trace, window.last.live);
		});
		assert.equal(await pageFrames(tab), 0, "reviewing, the page's own frames wait");
		assert.equal(await tab.evaluate(() => window.inReview(".time .now").textContent), "0.00");
		await tab.evaluate(() => window.inReview(".play").click());
		// It plays on, a frame at a time, to the recording's end, where it stops.
		await tab.waitForFunction(() => parseFloat(window.inReview(".time .now").textContent) >= 0.3, null, { polling: 100, timeout: 8_000 });
		assert.equal(await pageFrames(tab, 200), 0, "and still they wait while it plays");
		await tab.waitForFunction((end) => window.inReview(".time .now").textContent === end, (trace.duration / 1000).toFixed(2), { polling: 100, timeout: 8_000 });
		await tab.evaluate(() => window.opened.close());
		assert.ok((await pageFrames(tab)) > 5, "closed, the page's loop goes on");
	} finally {
		await tab.close();
	}
	assert.deepEqual(errors, []);
});

const WRAPPED_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Wrapped</title>
<style>body { margin: 24px; font: 15px system-ui; } .box { width: 80px; height: 60px; background: #36c; transition: transform 600ms ease-in-out; } .box.go { transform: translateX(300px); }</style>
<script>${WRAP_FRAMES}</script>
</head>
<body>
<div class="box" id="box"></div><button id="go">Go</button>
<script>
document.getElementById("go").addEventListener("click", () => document.getElementById("box").classList.add("go"));
${FRAME_LOOP}
</script>
</body>
</html>
`;

test("the whole kit on a page that wraps requestAnimationFrame as it loads: the review plays; a recording kept with gaps opens; one that can't open leaves the page running, and says so", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const hub = await startHub("wrapped");
	const folder = join(HOME, "wrapped", "project", "site");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), WRAPPED_PAGE);
	const tab = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	const errors = [];
	tab.on("pageerror", (error) => errors.push(error.message));
	const timeNow = async () => parseFloat(await tab.locator(".rec .time .now").textContent());
	try {
		const { data: board } = await hub.call("/api/boards", { target: folder, cwd: join(HOME, "wrapped", "project") });
		await tab.goto(board.open);
		await tab.locator(".dock").waitFor();
		await until(async () => (await hub.call("/api/boards?all=1")).data.boards.find((one) => one.id === board.id)?.connected, "the page to join its board");
		// early.js is on the page, from before the page's own function: it holds the page's frames, and keeps the kit's.
		assert.equal(await tab.evaluate(() => typeof window.__contextpenEarly?.frame), "function");
		assert.ok((await pageFrames(tab)) > 5);

		await tab.evaluate(() => window.__contextpen.record());
		await tab.waitForTimeout(150);
		await tab.locator("#go").click();
		await tab.waitForTimeout(900);
		const id = await tab.evaluate(() => window.__contextpen.stopRecording());
		await tab.locator(".rec").waitFor();
		assert.equal(await pageFrames(tab), 0, "reviewing, the page's own frames wait");
		assert.equal(await timeNow(), 0);
		await tab.locator(".rec .play").click();
		await until(async () => (await timeNow()) >= 0.3, "the review to play");
		assert.equal(await pageFrames(tab, 200), 0, "and still they wait while it plays");
		await tab.locator(".rec .close").click();
		await tab.locator(".rec").waitFor({ state: "detached" });
		assert.ok((await pageFrames(tab)) > 5, "closed, the page's loop goes on");

		// The same recording as a hub that cut it for its size would have kept it: it opens on what's left.
		const { trace } = (await hub.call(`/api/recordings/${id}`)).data;
		const cut = structuredClone(trace);
		cut.three = { objects: [{ id: "Door", kind: "mesh", name: "Door", detail: "", canvas: null, samples: [[0, 0, 0, 0, 0, 0, 0, 1, 1, 1], [200, 1, 0, 0, 0, 0, 0, 1, 1, 1], null] }, null], clips: [] };
		cut.elements[0].samples.push(null);
		cut.elements.push(null);
		writeFileSync(join(hub.data, "recordings", "r_keptwithgaps.json"), JSON.stringify({ id: "r_keptwithgaps", board: board.id, at: Date.now(), by: "person", trace: cut }));
		assert.equal(await tab.evaluate(() => window.__contextpen.openRecording("r_keptwithgaps").then(Boolean)), true);
		await tab.locator(".rec").waitFor();
		// Between the two, on a busy machine, it may count a slow frame.
		assert.match(await tab.locator(".rec .meta").textContent(), /1 3D object moved( · \d+ slow frames?)? · not whole$/);
		await tab.locator(".rec .play").click();
		await until(async () => (await timeNow()) >= 0.2, "that review to play");
		await tab.locator(".rec .close").click();
		await tab.locator(".rec").waitFor({ state: "detached" });

		// Something the review needs can't be made on this page: it doesn't open, the person is told, and the page runs.
		await tab.evaluate(() => {
			window.Observer = window.ResizeObserver;
			window.ResizeObserver = class {
				constructor() {
					throw new Error("no observer here");
				}
			};
		});
		assert.equal(await tab.evaluate((recording) => window.__contextpen.openRecording(recording), id), null);
		await tab.locator(".toast", { hasText: "Couldn't open that recording: the page is as it was" }).waitFor();
		assert.equal(await tab.locator(".rec").count(), 0, "no panel is left behind");
		assert.ok((await pageFrames(tab)) > 5, "and the page isn't held");
		// Once it can be made again, the recording opens.
		await tab.evaluate(() => {
			window.ResizeObserver = window.Observer;
		});
		assert.equal(await tab.evaluate((recording) => window.__contextpen.openRecording(recording).then(Boolean), id), true);
		await tab.locator(".rec").waitFor();
		assert.equal(await pageFrames(tab), 0);
	} finally {
		await tab.close();
		await hub.stop();
	}
	assert.deepEqual(errors, []);
});
