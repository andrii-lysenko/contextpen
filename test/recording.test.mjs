/**
 * A recording in words: how values moved (pace, overshoot), where in the code motion starts, and a stretch or one
 * element of a recording. Pure functions, no browser.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { cutOf, sheetTimes, stripTimes } from "../plugin/web/canvas-film.js";
import { parseTransform, siteOf } from "../plugin/web/recorder.js";
import {
	animationLabel,
	beginsAt,
	bezierOf,
	checkTrace,
	diffTraces,
	easeAt,
	easingOf,
	elementMatches,
	fitBezier,
	measureMotion,
	motionOf,
	motionWords,
	runsOf,
	sameAnimationIn,
	siteWords,
	soundTrace,
	timingWords,
	traceText,
} from "../plugin/web/recording-words.js";

/** A cubic-bezier easing, as CSS defines it. */
const bezier = (x1, y1, x2, y2) => (x) => {
	let low = 0;
	let high = 1;
	for (let step = 0; step < 40; step += 1) {
		const middle = (low + high) / 2;
		const at = 3 * (1 - middle) ** 2 * middle * x1 + 3 * (1 - middle) * middle ** 2 * x2 + middle ** 3;
		if (at < x) low = middle;
		else high = middle;
	}
	const t = (low + high) / 2;
	return 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t ** 2 * y2 + t ** 3;
};

/** Samples of an element sliding up 100 px over 400 ms with an easing, a frame at a time. */
const slide = (easing, frames = 24) =>
	Array.from({ length: frames + 1 }, (_, index) => [index * 16.7, 0, 100 * (1 - easing(index / frames)), 1, 0, 1, 40, 100, 200, 40]);

test("how a value moved: its pace against a steady one, read from the frames", () => {
	const paces = {
		linear: [(t) => t, "at a steady speed"],
		ease: [bezier(0.25, 0.1, 0.25, 1), "eases out"],
		"ease-in": [bezier(0.42, 0, 1, 1), "eases in"],
		"ease-out": [bezier(0, 0, 0.58, 1), "eases out"],
		"ease-in-out": [bezier(0.42, 0, 0.58, 1), "eases in and out"],
	};
	for (const [name, [easing, pace]] of Object.entries(paces)) {
		assert.ok(motionWords(slide(easing), 0, 400).includes(pace), `${name} reads as "${pace}"`);
	}
});

test("an overshoot is said with how far and when; a box moved by its transform isn't said again as its edges", () => {
	const words = motionWords(slide(bezier(0.3, 2.4, 0.5, 0.6)), 0, 400);
	assert.match(words, /^translateY 100 px → -\d+(\.\d)? px at 0\.\d\d s \(past where it ends\) → 0 px$/);
	assert.doesNotMatch(words, /edge/, "the box moved with the transform: its edges aren't news");
	// Moved by layout alone (no transform), its edges are what moved.
	const pushed = [
		[0, 0, 0, 1, 0, 1, 40, 100, 200, 40],
		[100, 0, 0, 1, 0, 1, 40, 140, 200, 40],
	];
	assert.equal(motionWords(pushed, 0, 100), "top edge 100 px → 140 px");
	// The frame just after its end is the value it settled on.
	const settling = [...slide((t) => t, 10).slice(0, 10), [175, 0, 0, 1, 0, 1, 40, 100, 200, 40]];
	assert.match(motionWords(settling, 0, 150), /→ 0 px/);
});

test("a computed transform, as its parts: its scale across and up and down apart", () => {
	assert.deepEqual(parseTransform("none"), { tx: 0, ty: 0, scale: 1, scaleY: 1, rotate: 0 });
	assert.deepEqual(parseTransform("matrix(1.2, 0, 0, 1.2, 10, -6)"), { tx: 10, ty: -6, scale: 1.2, scaleY: 1.2, rotate: 0 });
	assert.deepEqual(parseTransform("matrix(1, 0, 0, 0.5, 0, 0)"), { tx: 0, ty: 0, scale: 1, scaleY: 0.5, rotate: 0 }, "scaleY(0.5)");
	const turned = parseTransform("matrix(0, 1, -1, 0, 0, 0)");
	assert.equal(turned.rotate, 90);
	const deep = parseTransform("matrix3d(1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 5, 7, 0, 1)");
	assert.equal(deep.ty, 7);
	assert.equal(deep.scaleY, 2);
});

test("where in the page's code motion starts: past the kit's frames and a library's, named by its function", () => {
	const chrome = [
		"Error",
		"    at HTMLElement.__contextpenAnimate [as animate] (http://localhost:5173/p/b_1/index.html:1:200)",
		"    at http://localhost:5173/src/app.js:6:8",
		"    at NodeList.forEach (<anonymous>)",
		"    at showCards (http://localhost:5173/src/app.js:5:8)",
		"    at http://localhost:5173/src/app.js:20:1",
	].join("\n");
	assert.deepEqual(siteOf(chrome), { fn: null, url: "http://localhost:5173/src/app.js", line: 6, column: 8, within: "showCards" });
	assert.equal(siteWords(siteOf(chrome)), "http://localhost:5173/src/app.js:6 (in showCards)");

	const firefox = ["__contextpenAnimate@http://localhost:5173/index.html:1:200", "fadeIn@http://localhost:5173/src/hero.js?t=17:12:3", "@http://localhost:5173/src/hero.js?t=17:30:1"].join("\n");
	assert.equal(siteWords(siteOf(firefox)), "fadeIn at http://localhost:5173/src/hero.js:12", "without a dev server's ?t=");

	const library = [
		"Error",
		"    at Object.animate (http://localhost:5173/node_modules/.vite/deps/motion.js?v=3:900:10)",
		"    at Ticker.tick (http://localhost:5173/node_modules/.vite/deps/motion.js?v=3:120:4)",
		"    at Hero (http://localhost:5173/src/Hero.tsx:14:5)",
	].join("\n");
	assert.equal(siteOf(library).fn, "Hero", "the page's own code, past the library's");
	const only = "Error\n    at Object.animate (https://cdn.jsdelivr.net/npm/gsap/dist/gsap.js:1:1)";
	assert.match(siteWords(siteOf(only)), /inside a library/);
	assert.equal(siteOf("Error\n    at <anonymous>"), null);
});

const TRACE = {
	version: 1,
	url: "http://localhost:5173/?x=1",
	title: "Hero",
	fromStart: false,
	duration: 2000,
	sampledFrom: 0,
	reducedMotion: false,
	animations: [
		{ kind: "css-transition", name: "transform", element: "e1", start: 100, end: 400, duration: 300, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "ease-in", playbackRate: 1, keyframes: [], css: null, site: null },
		{ kind: "web-animation", name: null, element: "e2", start: 900, end: 1500, duration: 400, delay: 200, endDelay: 0, iterations: 1, direction: "normal", easing: "ease-out", playbackRate: 1, keyframes: [], css: null, site: { fn: null, within: "showCards", url: "http://localhost:5173/src/app.js", line: 6 } },
		{ kind: "css-animation", name: "spin", element: "e2", start: 0, end: null, duration: 1000, delay: 0, endDelay: 0, iterations: "infinite", direction: "normal", easing: "linear", playbackRate: 1, keyframes: [], css: null, site: null },
	],
	scripted: [],
	loops: [],
	longFrames: [{ at: 1200, duration: 80, scripts: [] }],
	shifts: [{ at: 300, value: 0.12, elements: ['the image "Hero"'] }],
	elements: [
		{ id: "e1", name: 'the section "Drawer"', selector: ".drawer", samples: [] },
		{ id: "e2", name: 'the card "Salsa"', selector: ".card", samples: [] },
	],
};

test("a recording in words: all of it, a stretch, or one element's part", () => {
	const all = traceText(TRACE);
	assert.match(all, /^Recording of "Hero" \(http:\/\/localhost:5173\/\), 2\.00 s from when recording began\./);
	assert.match(all, /- 0\.10–0\.40 s · the section "Drawer" \(css: \.drawer\) — CSS transition of transform: 300 ms, easing ease-in, once/);
	assert.match(all, /- 1\.10–1\.50 s · the card "Salsa" \(css: \.card\) — Web Animation: 400 ms, after a 200 ms delay, easing ease-out, once\n {4}started by http:\/\/localhost:5173\/src\/app\.js:6 \(in showCards\)/, "seen from when it moves");
	// The page's endless background loops come last, in a line; asked for all, each is said in full.
	assert.match(all, /- Looping all through, from before the recording \(1 endless animation\): spin 1 s\. Each in full: ask for all of it\.$/);
	assert.match(traceText(TRACE, { id: "r_abc123" }), /Each in full: record with recording r_abc123 and all, or contextpen recording r_abc123 --all\./);
	assert.match(traceText(TRACE, { all: true }), /- 0\.00–2\.00 s \(still running when recording stopped\) · the card "Salsa" .* repeating forever/);
	assert.match(all, /- 0\.30 s: the layout shifted \(0\.12\): the image "Hero" moved/);

	const stretch = traceText(TRACE, { from: 1000, to: 1300, heading: false });
	assert.match(stretch, /^In 1\.00–1\.30 s:/);
	assert.doesNotMatch(stretch, /Drawer/, "only what moved then");
	assert.match(stretch, /a frame took 80 ms/);

	const one = traceText(TRACE, { selector: ".drawer", heading: false });
	assert.doesNotMatch(one, /Salsa/, "only that element");
	assert.match(traceText(TRACE, { from: 1600, to: 1700, selector: ".drawer", heading: false }), /nothing moved then/);
});

test("an animation's label and timing, for the review's clips", () => {
	assert.equal(animationLabel(TRACE.animations[0]), "transform · 300 ms");
	assert.equal(animationLabel(TRACE.animations[1]), "showCards · 400 ms", "a script's animation by the function that started it");
	assert.equal(beginsAt(TRACE.animations[1]), 1100);
	assert.equal(timingWords({ duration: 450, delay: 0, easing: "linear", keyframes: [{ easing: "cubic-bezier(0.3, 2.4, 0.5, 0.6)" }, { easing: "linear" }], iterations: 2, direction: "alternate", playbackRate: 1 }), "450 ms, easing cubic-bezier(0.3, 2.4, 0.5, 0.6) (on each keyframe), 2 times, alternate");
});

/** A card popping in with an easing: a recording of it, its frames as the easing makes them, every `every` ms. */
const popping = (easing, { duration = 450, every = 16.7, slowFrame = null } = {}) => {
	const curve = bezier(...bezierOf(easing));
	const frames = Math.round(duration / every);
	const samples = Array.from({ length: frames + 1 }, (_, index) => {
		const share = curve(index / frames);
		return [index * every, 0, 0, Math.round((0.8 + 0.2 * share) * 1000) / 1000, 0, Math.min(1, share), 40, 100, 280, 160];
	});
	return {
		version: 1,
		duration: 2000,
		fromStart: true,
		url: "http://localhost:5173/",
		animations: [
			{
				kind: "css-animation",
				name: "pop",
				element: "e1",
				start: 0,
				end: duration,
				duration,
				delay: 0,
				endDelay: 0,
				iterations: 1,
				easing: "linear",
				playbackRate: 1,
				keyframes: [
					{ offset: 0, easing, props: { transform: "scale(0.8)", opacity: "0" } },
					{ offset: 1, easing: "linear", props: { transform: "scale(1)", opacity: "1" } },
				],
			},
		],
		elements: [{ id: "e1", name: 'the card "Regular"', selector: "body > main > article", tag: "article", classes: ["card", "plan"], domId: "regular", samples }],
		longFrames: slowFrame ? [slowFrame] : [],
		shifts: [],
		scripted: [],
		loops: [],
	};
};

test("easings as numbers: keywords and cubic-beziers read, a curve drawn by hand fitted to the numbers a person would write", () => {
	assert.deepEqual(bezierOf("ease-out"), [0, 0, 0.58, 1]);
	assert.deepEqual(bezierOf("cubic-bezier(0.34, 1.56, 0.64, 1)"), [0.34, 1.56, 0.64, 1]);
	assert.equal(bezierOf("steps(4)"), null);
	assert.ok(Math.abs(easeAt([0, 0, 1, 1], 0.3) - 0.3) < 0.001);
	const drawn = (curve) => [{ x: 0, y: 0 }, ...Array.from({ length: 25 }, (_, index) => ({ x: index / 24, y: curve(index / 24) })), { x: 1, y: 1 }];
	// Drawn as an ease-out cubic, from a strange curve: the fit finds the common one.
	assert.deepEqual(fitBezier(drawn((x) => 1 - (1 - x) ** 3), [0.45, 1.37, 1, 0.88]).map((n) => Math.round(n * 10) / 10), [0.3, 1, 0.7, 1]);
	const bounce = fitBezier(drawn(bezier(0.34, 1.56, 0.64, 1)));
	for (let step = 0; step <= 20; step += 1) assert.ok(Math.abs(easeAt(bounce, step / 20) - bezier(0.34, 1.56, 0.64, 1)(step / 20)) < 0.01);
	assert.equal(easingOf(popping("cubic-bezier(0.34, 1.56, 0.64, 1)").animations[0]), "cubic-bezier(0.34, 1.56, 0.64, 1)", "a CSS animation's easing is on its keyframes");
});

test("an animation's overshoot, from its keyframes and easing however seldom the frames came, or from the frames", () => {
	const smooth = motionOf(popping("cubic-bezier(0.34, 1.56, 0.64, 1)"), popping("cubic-bezier(0.34, 1.56, 0.64, 1)").animations[0]);
	assert.equal(smooth.channel, "scale");
	assert.equal(Math.round(smooth.overshoot * 100), 10);
	assert.ok(smooth.designed);
	// Frames that came seldom (a busy page, a headless browser) miss the peak; the keyframes and easing don't.
	const sparse = popping("cubic-bezier(0.34, 1.56, 0.64, 1)", { every: 225 });
	const moved = motionOf(sparse, sparse.animations[0]);
	assert.equal(Math.round(moved.overshoot * 100), 10);
	assert.ok(moved.measured.overshoot < moved.overshoot - 0.01, `the frames alone would say less (${moved.measured.overshoot})`);
	const calm = popping("ease-out");
	assert.equal(motionOf(calm, calm.animations[0]).overshoot, 0);
});

test("two recordings side by side: what changed in timing, easing and overshoot, what's new and gone, and slow frames", () => {
	const before = popping("cubic-bezier(0.34, 1.56, 0.64, 1)", { slowFrame: { at: 300, duration: 120, scripts: [] } });
	const after = popping("cubic-bezier(0.25, 1, 0.5, 1)", { duration: 300 });
	assert.deepEqual(diffTraces(before, after), [
		'- the card "Regular" "pop": 450 → 300 ms; easing cubic-bezier(0.34, 1.56, 0.64, 1) → cubic-bezier(0.25, 1, 0.5, 1); overshoot 10% → none',
		"- slow frames: 1 → 0",
	]);
	assert.deepEqual(diffTraces(after, after), [], "nothing changed");
	const added = { ...after, animations: [...after.animations, { ...after.animations[0], kind: "css-transition", name: "opacity", keyframes: [] }] };
	assert.match(diffTraces(after, added).join("\n"), /- new: the card "Regular" \(transition of opacity\), 300 ms/);
	assert.match(diffTraces(added, after).join("\n"), /- gone: the card "Regular" \(transition of opacity\)/);
	assert.equal(sameAnimationIn(before, after, after.animations[0]), before.animations[0]);
});

test("checks: a recording against what its motion must keep to, each held or not, in words", () => {
	const element = popping("ease").elements[0];
	for (const [on, matches] of [
		[".card", true],
		[".card.plan", true],
		["article.card", true],
		["#regular", true],
		["article", true],
		["Regular", true],
		[".hero", false],
		["div.card", false],
	]) {
		assert.equal(elementMatches(element, on), matches, on);
	}
	const bouncy = popping("cubic-bezier(0.34, 1.56, 0.64, 1)", { slowFrame: { at: 100, duration: 90, scripts: [] } });
	const checked = checkTrace(bouncy, [{ on: ".card", animation: "pop", maxOvershoot: "5%", maxDuration: 500 }, { maxFrame: 50 }, { maxFrame: 50, after: 200 }, { on: ".hero" }]);
	assert.equal(checked.ok, false);
	assert.deepEqual(checked.lines, [
		'✗ the card "Regular" "pop": overshoot 10% (at most 5%); 450 ms (at most 500 ms)',
		"✗ the longest frame: 90 ms (at most 50 ms)",
		"✓ the longest frame after 0.20 s: none over 50 ms (at most 50 ms)",
		"✗ nothing animated on .hero",
	]);
	const calm = checkTrace(popping("ease-out"), [{ on: ".card", maxOvershoot: 5, easing: "cubic-bezier(0, 0, 0.58, 1)", maxDelay: 0 }, { maxSlowFrames: 0, maxShift: 0 }]);
	assert.equal(calm.ok, true, calm.lines.join("\n"));
	assert.equal(calm.lines[0], '✓ the card "Regular" "pop": overshoot 0% (at most 5%); delay 0 ms (at most 0 ms); easing ease-out');
	assert.equal(checkTrace(popping("ease"), []).ok, false, "no checks is no pass");
});

test("a recording made out of sight says so, and what to do about it", () => {
	assert.match(traceText({ ...TRACE, hidden: true }), /The page was out of sight while recording .* Ask the person to bring the page into view and record again\.$/m);
	assert.doesNotMatch(traceText(TRACE), /out of sight/);
});

test("a stretch where nothing moved says so, however many lines the recording's heading has", () => {
	for (const heading of [{}, { reducedMotion: true }, { hidden: true }, { reducedMotion: true, hidden: true, fromStart: true, sampledFrom: 400 }]) {
		const text = traceText({ ...TRACE, ...heading }, { from: 1600, to: 1700, selector: ".drawer" });
		assert.match(text, /\nIn 1\.60–1\.70 s:\n- nothing moved then\.$/, `${JSON.stringify(heading)}:\n${text}`);
	}
	// All of a recording in which nothing moved, recorded with reduced motion asked for.
	const still = { ...TRACE, reducedMotion: true, animations: [], longFrames: [], shifts: [] };
	assert.match(traceText(still), /^Recording of .*\nThe browser asked for reduced motion.*\n- nothing moved then\.$/);
	// Where something moved, it isn't said.
	assert.doesNotMatch(traceText({ ...TRACE, reducedMotion: true, hidden: true }, { from: 100, to: 400 }), /nothing moved then/);
});

test("a canvas's film in pictures: a strip's moments round a mark or across a stretch, what it cuts to, and the words", () => {
	// Round a moment: 8 frames 100 ms apart, the moment among them, kept within the film.
	assert.deepEqual(stripTimes({ at: 1200, startAt: 0, endAt: 4000 }), [900, 1000, 1100, 1200, 1300, 1400, 1500, 1600]);
	assert.deepEqual(stripTimes({ at: 50, startAt: 0, endAt: 4000 }), [0, 100, 200, 300, 400, 500, 600, 700]);
	assert.deepEqual(stripTimes({ at: 3990, startAt: 0, endAt: 4000 }).at(-1), 3999);
	// A filmed canvas that came into sight late begins there.
	assert.equal(stripTimes({ at: 100, startAt: 600, endAt: 4000 })[0], 600);
	// Across a stretch: evenly, ends included; a short one, every 100 ms round its middle.
	assert.deepEqual(stripTimes({ from: 0, to: 3500, startAt: 0, endAt: 4000 }), [0, 500, 1000, 1500, 2000, 2500, 3000, 3500]);
	assert.deepEqual(stripTimes({ from: 1000, to: 1200, startAt: 0, endAt: 4000 }), [800, 900, 1000, 1100, 1200, 1300, 1400, 1500]);
	// A sheet of the whole film: every half second or so, 4 to 12 frames.
	assert.deepEqual(sheetTimes({ startAt: 0, endAt: 1500 }), { times: [0, 500, 1000, 1499], every: 500 });
	assert.equal(sheetTimes({ startAt: 0, endAt: 20_000 }).times.length, 12);
	// A strip shows what the mark covers with room round it, never less than a third of the canvas; or all of it.
	assert.deepEqual(cutOf(null), { x: 0, y: 0, width: 1, height: 1 });
	const cut = cutOf({ x: 0.4, y: 0.4, width: 0.1, height: 0.1 });
	assert.ok(cut.width === 0.3 && cut.height === 0.3 && cut.x < 0.4 && cut.x + cut.width > 0.5, JSON.stringify(cut));
	assert.ok(cutOf({ x: 0.9, y: 0.9, width: 0.1, height: 0.1 }).x + 0.3 <= 1, "kept within the canvas");

	// In words: a canvas is said to be filmed, with its sheet to open.
	const filmed = {
		...TRACE,
		films: [{ id: "c1", kind: "canvas", name: 'the canvas "Scene"', selector: "#scene", width: 960, height: 540, startAt: 0, endAt: 2000, sheet: "/tmp/r_x-c1-sheet.jpg", sheetEvery: 500 }],
	};
	assert.match(traceText(filmed), /- 0\.00–2\.00 s · the canvas "Scene" \(css: #scene, 960×540\) — a canvas: what's drawn in it isn't in the page's layout, so it was filmed; a sheet of its frames, every 0\.50 s: \/tmp\/r_x-c1-sheet\.jpg/);
	assert.doesNotMatch(traceText(filmed, { selector: ".drawer", heading: false }), /Scene/, "only the canvas asked about");
});

test("a busy page's recording stays short: its background loops by what they belong to, alike 3D objects as one", () => {
	const loop = (name, duration) => ({ kind: "css-animation", name, element: "e1", start: -4000, end: null, duration, delay: 0, endDelay: 0, iterations: "infinite", easing: "linear", keyframes: [] });
	const trace = {
		version: 1,
		url: "http://localhost:3100/",
		title: "Studio",
		duration: 3000,
		animations: [
			loop("BubboScene_sun___ij1n", 6000),
			loop("BubboScene_sway__mQrzG", 5000),
			loop("BubboScene_sway__mQrzG", 5000),
			loop("BubboScene_bubble__1YtRr", 2900),
			loop("BubboScene_bubble__1YtRr", 4100),
			loop("emberPulse", 3200),
			loop("emberPulse", 3200),
			{ ...loop("pop", 450), iterations: 1, start: 200, end: 650 },
		],
		elements: [{ id: "e1", name: "the element", selector: ".x", samples: [] }],
		scripted: [],
		loops: [],
		longFrames: [],
		shifts: [],
		three: {
			clips: [],
			objects: [0, 1, 2, 3].map((n) => ({ id: `three-${n}`, kind: "line", name: "LineSegments", detail: "", samples: [[0, 0, 0, 0, 0, n * 10, 0, 1, 1, 1], [1500, 0, 0, 0, 5, n * 10 + 8, 0, 1, 1, 1], [3000, 0, 0, 0, 10, n * 10 + 16, 0, 1, 1, 1]] })),
		},
	};
	const text = traceText(trace);
	assert.match(text, /^- 0\.20–0\.65 s · the element \(css: \.x\) — CSS animation "pop"/m, "what started and ended comes first");
	assert.match(text, /- Looping all through, from before the recording \(7 endless animations\): BubboScene: sun 6 s, sway 5 s ×2, bubble 2\.9–4\.1 s ×2; emberPulse 3\.2 s ×2\./);
	assert.match(text, /- 0\.00–3\.00 s · 4 three\.js lines LineSegments \[thing:three-0, thing:three-1, thing:three-2, thing:three-3\] — each moved: rotation x, rotation y, at a steady speed/);
	assert.ok(text.split("\n").length <= 5, text);
	// All of it, asked for: each loop and each object on its own.
	assert.equal((traceText(trace, { all: true }).match(/repeating forever/g) ?? []).length, 7);
	assert.equal((traceText(trace, { all: true }).match(/the three\.js line LineSegments/g) ?? []).length, 4);
	// Recorded from the page's start, the loops begin as it loads (by when motion was first measured): they're the
	// page's background all the same; one that starts later is said on its own.
	const loaded = { ...trace, fromStart: true, sampledFrom: 120, animations: trace.animations.map((one) => (one.iterations === "infinite" ? { ...one, start: 110 } : one)) };
	loaded.animations.push({ ...loop("BubboScene_earRight__j00KF", 9000), start: 2610 });
	const fromStart = traceText(loaded);
	assert.match(fromStart, /- Looping all through, from as the page loaded \(7 endless animations\): BubboScene: sun 6 s, sway 5 s ×2, bubble 2\.9–4\.1 s ×2; emberPulse 3\.2 s ×2\./);
	assert.match(fromStart, /^- 2\.61–3\.00 s .* CSS animation "BubboScene_earRight__j00KF"/m);
});

/** A frame of an element, with its place on the page and its scale up and down: [t, tx, ty, scale, rotate, opacity, x, y, width, height, scaleY]. */
const frame = (t, { tx = 0, ty = 0, scale = 1, rotate = 0, opacity = 1, x = 40, y = 100, width = 200, height = 40, scaleY = scale } = {}) => [t, tx, ty, scale, rotate, opacity, x, y, width, height, scaleY];

/** A recording of one element with some animations on it, and its frames. */
const oneElement = (animations, samples, element = {}) => ({
	version: 1,
	url: "http://localhost:5173/",
	title: "Card",
	duration: 1000,
	fromStart: false,
	sampledFrom: 0,
	animations: animations.map((animation) => ({ element: "e1", start: 0, end: 400, duration: 400, delay: 0, endDelay: 0, iterations: 1, direction: "normal", easing: "linear", playbackRate: 1, keyframes: [], css: null, site: null, ...animation })),
	scripted: [],
	loops: [],
	longFrames: [],
	shifts: [],
	elements: [{ id: "e1", name: 'the card "Pro"', selector: ".card", path: "body > main > article", tag: "article", classes: ["card"], samples, ...element }],
});

test("'as it played' says what each animation moves: a colour moves nothing, and motion none of them makes has a line of its own", () => {
	const samples = Array.from({ length: 21 }, (_, index) => frame(index * 20, { scale: 1 + index * 0.01, ty: index >= 15 ? (index - 15) * 4 : 0 }));
	const trace = oneElement(
		[
			{ kind: "css-transition", name: "scale", keyframes: [{ offset: 0, easing: "linear", props: { scale: "1" } }, { offset: 1, easing: "linear", props: { scale: "1.2" } }] },
			{ kind: "css-transition", name: "background-color", keyframes: [{ offset: 0, easing: "linear", props: { backgroundColor: "rgb(0, 0, 255)" } }, { offset: 1, easing: "linear", props: { backgroundColor: "rgb(255, 0, 0)" } }] },
		],
		samples
	);
	const text = traceText(trace);
	const [scaleLine, colourLine] = text.split("\n- ").slice(1, 3);
	assert.match(scaleLine, /CSS transition of scale[^]*as it played: scale 1× → 1\.2×/);
	assert.doesNotMatch(scaleLine, /translateY/, "a script's move isn't the scale transition's");
	assert.match(colourLine, /CSS transition of background-color/);
	assert.doesNotMatch(colourLine, /as it played/, "a colour moves nothing that's measured");
	assert.match(text, /- 0\.30–0\.40 s · the card "Pro" \(css: \.card\) — moved otherwise, by none of its animations \(a script, or its layout\): translateY 0 px → 20 px/);
	// Its check has nothing to measure on the colour, and says so rather than 0%.
	const checked = checkTrace(trace, [{ on: ".card", animation: "background-color", maxOvershoot: "5%" }]);
	assert.deepEqual(checked.lines, ['✓ the card "Pro" (transition of background-color): no overshoot to measure (it animates background-color, which doesn\'t move it)']);
});

test("scaled one way: its scale across and up and down are said apart, and keyframes of translate, scale and scaleY are read", () => {
	const samples = Array.from({ length: 11 }, (_, index) => frame(index * 40, { scaleY: 0.5 + index * 0.05 }));
	assert.equal(motionWords(samples, 0, 400), "scaleY 0.5× → 1×, at a steady speed");
	const uniform = Array.from({ length: 11 }, (_, index) => frame(index * 40, { scale: 0.5 + index * 0.05 }));
	assert.equal(motionWords(uniform, 0, 400), "scale 0.5× → 1×, at a steady speed");
	// A recording from before scaleY was measured: ten columns, read as they were.
	assert.equal(motionWords(uniform.map((one) => one.slice(0, 10)), 0, 400), "scale 0.5× → 1×, at a steady speed");

	const springy = "cubic-bezier(0.34, 1.56, 0.64, 1)";
	for (const [props, channel] of [
		[[{ translate: "0 40px" }, { translate: "0 0" }], "translateY"],
		[[{ scale: "0.8" }, { scale: "1" }], "scale"],
		[[{ transform: "scaleY(0.5)" }, { transform: "scaleY(1)" }], "scaleY"],
		[[{ transform: "translate3d(0, 24px, 0)" }, { transform: "none" }], "translateY"],
	]) {
		const trace = oneElement([{ kind: "css-animation", name: "in", keyframes: props.map((one, index) => ({ offset: index, easing: index ? "linear" : springy, props: one })) }], [frame(0), frame(400)]);
		const motion = motionOf(trace, trace.animations[0]);
		assert.equal(motion?.channel, channel, JSON.stringify(props));
		assert.equal(Math.round(motion.overshoot * 100), 10, `${JSON.stringify(props)}: from its keyframes and easing`);
	}
});

test("motion that can't be measured says why; a box moved by its layout is measured by its edges", () => {
	const keyless = { kind: "css-animation", name: "in", keyframes: [] };
	assert.deepEqual(measureMotion(oneElement([{ ...keyless, element: null, target: { name: "the card", selector: ".card" } }], []), { ...keyless, element: null, start: 0, end: 400, duration: 400, delay: 0 }), {
		unmeasured: "its element's frames weren't kept: the recording hit its limit of elements",
	});
	const trace = oneElement([keyless], [frame(0)], {});
	assert.deepEqual(measureMotion(trace, trace.animations[0]), { still: true }, "measured before it began, and not again: it held still");
	const full = { ...trace, dropped: { animations: 0, elements: 0, samples: 40 } };
	assert.deepEqual(measureMotion(full, full.animations[0]), { unmeasured: "its frames weren't kept: the recording hit its limit of frames" });
	// Moved by its width (a layout animation): its edges are what moved.
	const widening = oneElement([{ kind: "css-transition", name: "width", keyframes: [] }], Array.from({ length: 11 }, (_, index) => frame(index * 40, { width: 200 + index * 10 })));
	assert.equal(motionOf(widening, widening.animations[0]).channel, "width");
});

test("a transition turned back is one record with runs; a recording's limits are said; one element's part is found by either of its selectors", () => {
	const samples = [frame(0), ...Array.from({ length: 10 }, (_, index) => frame(100 + index * 30, { tx: index * 10 })), ...Array.from({ length: 10 }, (_, index) => frame(500 + index * 30, { tx: 90 - index * 10 }))];
	const keys = (from, to) => [{ offset: 0, easing: "ease", props: { transform: `translateX(${from}px)` } }, { offset: 1, easing: "ease", props: { transform: `translateX(${to}px)` } }];
	const trace = {
		...oneElement([{ kind: "css-transition", name: "transform", start: 100, end: 400, duration: 300, easing: "ease", keyframes: keys(0, 90), runs: [{ start: 500, end: 800, duration: 300, delay: 0, easing: "ease", keyframes: keys(90, 0) }] }], samples),
		dropped: { animations: 12, elements: 3, samples: 0 },
	};
	assert.equal(runsOf(trace.animations[0]).length, 2);
	assert.equal(runsOf(trace.animations[0])[1].cut, false, "a run isn't cut short because the first was");
	const text = traceText(trace);
	assert.match(text, /- 0\.10–0\.40 s · the card "Pro" \(css: \.card\) — CSS transition of transform: 300 ms, easing ease, once\n.*\n {4}as it played: translateX 0 px → 90 px.*\n {4}again 0\.50–0\.80 s, as it played: translateX 90 px → 0 px/);
	assert.match(text, /\n- The recording hit its limits, so some of what moved isn't in it: 12 more animations weren't kept; 3 more elements moved without their frames being kept\. Record a shorter stretch to have all of it\.$/);
	// A stretch with only its second run: that one is said.
	assert.match(traceText(trace, { from: 550, to: 700, heading: false }), /^In 0\.55–0\.70 s:\n- 0\.50–0\.80 s · the card "Pro"/);
	// A mark drawn on it carries the kit's selector for it: the same element.
	assert.match(traceText(trace, { selector: "body > main > article", heading: false }), /CSS transition of transform/);
	assert.ok(elementMatches(trace.elements[0], "body > main > article"));
	// An animation whose element had no slot is still named, and found by its selector.
	const slotless = { ...trace, animations: [{ ...trace.animations[0], element: null, target: { name: 'the card "Max"', selector: ".max", tag: "article", classes: ["max"] } }] };
	assert.match(traceText(slotless, { selector: ".max", heading: false }), /· the card "Max" \(css: \.max\) — CSS transition of transform/);
	assert.match(checkTrace(slotless, [{ on: ".max", maxDuration: 500 }]).lines[0], /^✓ the card "Max" \(transition of transform\): 300 ms/);
});

test("a box's width is measured by its frames alone: its padding, which its keyframes leave out, makes no wind-up", () => {
	// Its keyframes say 200 → 300 px; its box, padding and all, goes 220 → 320 px, past that on the way.
	const widths = [220, 240, 262, 286, 308, 324, 330, 328, 324, 321, 320];
	const width = { kind: "css-transition", name: "width", easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", keyframes: [{ offset: 0, easing: "linear", props: { width: "200px" } }, { offset: 1, easing: "linear", props: { width: "300px" } }] };
	const trace = oneElement([width], widths.map((one, index) => frame(index * 40, { width: one })));
	const motion = motionOf(trace, trace.animations[0]);
	assert.equal(motion.channel, "width");
	assert.equal(motion.designed, false, "not read against keyframes its frames don't share");
	assert.equal(motion.windup, 0);
	assert.equal(Math.round(motion.overshoot * 100), 10, "10 px past its end, of 100");
	assert.match(checkTrace(trace, [{ on: ".card", maxOvershoot: "5%" }]).lines[0], /^✗ .*: overshoot 10% \(at most 5%\)$/);
});

test("a slow drift is motion too: each frame moves it less than half a pixel, and it's said", () => {
	const samples = Array.from({ length: 41 }, (_, index) => frame(index * 16, { ty: Math.round(index * 30) / 100, opacity: Math.max(0.5, 1 - index * 0.025) }));
	const fade = { kind: "css-transition", name: "opacity", end: 320, duration: 320, keyframes: [{ offset: 0, easing: "linear", props: { opacity: "1" } }, { offset: 1, easing: "linear", props: { opacity: "0.5" } }] };
	assert.match(traceText(oneElement([fade], samples)), /- 0\.00–0\.64 s · the card "Pro" \(css: \.card\) — moved otherwise, by none of its animations \(a script, or its layout\): translateY 0 px → 12 px/);
});

test("an animation on a ::before or ::after isn't measured by its element's frames: it says why, and a check on it fails saying so", () => {
	// The element itself is moved meanwhile (by a script); what's on its ::after is what the animation moves.
	const samples = Array.from({ length: 11 }, (_, index) => frame(index * 40, { tx: index * 4 }));
	const unread = oneElement([{ kind: "css-animation", name: "underline", pseudo: "::after", keyframes: [] }], samples);
	const why = "what it moves is its ::after, which isn't measured frame by frame, and its keyframes can't be read";
	assert.deepEqual(measureMotion(unread, unread.animations[0]), { unmeasured: why });
	assert.deepEqual(checkTrace(unread, [{ on: ".card", maxOvershoot: "5%" }]).lines, [`✗ the card "Pro" "underline": overshoot not measured (${why})`]);
	const text = traceText(unread);
	assert.doesNotMatch(text, /as it played/, "its element's frames aren't how its ::after moved");
	assert.match(text, /moved otherwise, by none of its animations \(a script, or its layout\): translateX 0 px → 40 px/);
	// Its keyframes read, how it's made to move is said from them.
	const keyed = oneElement(
		[{ kind: "css-animation", name: "underline", pseudo: "::after", keyframes: [{ offset: 0, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", props: { transform: "scaleX(0)" } }, { offset: 1, easing: "linear", props: { transform: "scaleX(1)" } }] }],
		samples
	);
	const motion = motionOf(keyed, keyed.animations[0]);
	assert.equal(motion.channel, "scale");
	assert.deepEqual(motion.points, [], "no frames of its ::after to show");
	assert.equal(Math.round(motion.overshoot * 100), 10);
});

test("a recording with gaps in it reads as what's left of it, and says so; a sound one is left as it is", () => {
	const frames = (count) => Array.from({ length: count }, (_, index) => [index * 16.7, index, 0, 0, 0, 0, 0, 1, 1, 1]);
	const sound = {
		version: 1,
		url: "http://localhost:5173/scene",
		title: "Scene",
		fromStart: false,
		duration: 1000,
		animations: [{ kind: "css-animation", name: "pop", element: "e1", start: 0, end: 300, duration: 300, delay: 0, iterations: 1, easing: "ease", keyframes: [{ offset: 0, easing: "ease", props: { opacity: "0" } }, { offset: 1, easing: "ease", props: { opacity: "1" } }] }],
		scripted: [],
		loops: [],
		longFrames: [],
		shifts: [],
		scroll: [[0, 0, 0]],
		elements: [{ id: "e1", name: "the badge", selector: ".badge", samples: [[0, 0, 0, 1, 0, 0, 10, 10, 80, 30, 1], [300, 0, 0, 1, 0, 1, 10, 10, 80, 30, 1]] }],
		three: { objects: [{ id: "Door", kind: "mesh", name: "Door", detail: "", canvas: "canvas", samples: frames(30) }], clips: [] },
	};
	// Sound: every list is the one it was given, and nothing is said to be missing.
	const same = soundTrace(sound);
	for (const key of ["animations", "elements", "scripted", "loops", "longFrames", "shifts", "scroll", "three"]) assert.equal(same[key], sound[key], key);
	assert.equal(same.dropped, undefined);
	assert.equal("films" in same, false, "a list it didn't have, it still doesn't");
	assert.doesNotMatch(traceText(same), /kept whole/);

	// As a hub that cut a recording for its size left it: nulls where objects, frames and whole lists were.
	const cut = structuredClone(sound);
	cut.three.objects.push(null, { id: "Ball", kind: "mesh", name: "Ball", detail: "", canvas: "canvas", samples: [[0, 0, 0, 0, 0, 0, 0, 1, 1, 1], null, null] }, { id: "Lid", kind: "mesh", name: "Lid", detail: "", canvas: "canvas", samples: null });
	cut.three.objects[0].samples.push(null);
	cut.three.clips = [null];
	cut.elements[0].samples.push(null);
	cut.elements.push(null);
	cut.animations.push(null);
	cut.longFrames = null;
	assert.throws(() => traceText(cut), TypeError, "as it is, its words can't be made");
	const mended = soundTrace(cut);
	// The Door's missing frame, the null object, the Ball's two frames and the Ball (one frame left says nothing), the
	// Lid's frames and the Lid, the clip, the element's frame, the element, the animation, the list of slow frames.
	assert.deepEqual(mended.dropped, { damaged: 12 });
	assert.deepEqual(
		mended.three.objects.map((object) => [object.id, object.samples.length]),
		[["Door", 30]]
	);
	assert.deepEqual([mended.animations.length, mended.elements.length, mended.elements[0].samples.length, mended.longFrames.length, mended.three.clips.length], [1, 1, 2, 0, 0]);
	assert.equal(cut.three.objects.length, 4, "the one given isn't changed");
	const words = traceText(mended);
	assert.match(words, /the three\.js mesh Door \[thing:Door\] — moved: position x 0 → 29/);
	assert.match(words, /\n- 12 parts of the recording weren't kept whole and are left out, so some of what moved isn't here: record again to have all of it\.$/);
	// Read again, it's the same: nothing more is missing from what was mended.
	assert.deepEqual(soundTrace(mended).dropped, { damaged: 12 });
	// With the recorder's own limits hit too, both are said.
	assert.match(traceText(soundTrace({ ...cut, dropped: { animations: 2, elements: 0, samples: 0 } })), /hit its limits, so some of what moved isn't in it: 2 more animations weren't kept\. Record a shorter stretch to have all of it\. 12 parts of the recording weren't kept whole/);

	for (const not of [null, "trace", [], { duration: 1000 }, { duration: "1000", animations: [] }, { duration: 1000, animations: {} }]) assert.equal(soundTrace(not), null);
});
