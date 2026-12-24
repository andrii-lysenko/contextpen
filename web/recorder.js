/**
 * Recording a page's motion: what animated, when, how its values actually moved, and where in the page's code it
 * comes from. The kit loads this; a recording runs for some seconds (from the page's start after a reload, or from
 * now) and comes out as a trace: plain data the hub keeps and turns into words for Claude (recording-words.js),
 * and the kit replays in the page for the person to review.
 *
 * What it reads:
 * - CSS animations and transitions and Web Animations, from document.getAnimations(): each one's element, name,
 *   keyframes and timing, and for CSS the rules that set it (the selector and the @keyframes, in which stylesheet);
 * - where in the page's scripts element.animate() and requestAnimationFrame are called;
 * - how the moving elements moved, a frame at a time (transform, opacity, where they are on the page and how big),
 *   including those a script moves itself;
 * - frames the browser took too long over (with the scripts in them, where the browser says), and layout shifts.
 */

/** The hub's origin: the kit's own scripts are there, and their frames and loops aren't the page's. */
const OURS = new URL(import.meta.url).origin;

/**
 * Most a recording keeps, so a busy page can't make it huge. Of the element slots, the last `forAnimations` are kept
 * for elements an animation moves; `candidates` is how many elements a script set the style of are watched, to see
 * whether they move, and `reads` how many of those are read in one frame (the rest wait for the next), so a page
 * that sets the style of hundreds of elements at once isn't slowed by it; `runs` is how many times one transition
 * may be turned back or run again in one record.
 */
const LIMITS = { animations: 200, elements: 40, forAnimations: 10, candidates: 400, reads: 60, runs: 20, samples: 900, allSamples: 12_000, keyframes: 16, props: 8, longFrames: 60, shifts: 60, loops: 30, scroll: 2000 };

/** A frame of a stack as Chrome ("at fn (url:1:2)") or Firefox and Safari ("fn@url:1:2") write it. */
const parseFrame = (line) => {
	const chrome = /^\s*at (?:(.+?) \()?((?:https?|blob):.+?):(\d+):(\d+)\)?\s*$/.exec(line);
	const other = /^(.*?)@((?:https?|blob):.+?):(\d+):(\d+)\s*$/.exec(line);
	const match = chrome ?? other;
	if (!match) return null;
	const fn = (match[1] ?? "").replace(/^async\s+/, "").replace(/^Object\./, "").trim();
	return { fn: fn && fn !== "<anonymous>" ? fn : null, url: match[2], line: Number(match[3]), column: Number(match[4]) };
};

/** The id a review gives the animations it replays. */
export const REPLAY = "contextpen-replay";

const LIBRARY = /node_modules|\/\.vite\/deps\/|\/@fs\/|cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare/;

/**
 * Where in the page's code a call was made: the first frame that's the page's own, past the kit's and, when the
 * page's code is further down, past a library's (GSAP's ticker, Framer Motion's).
 */
export const siteOf = (stack) => {
	const frames = String(stack ?? "")
		.split("\n")
		.map(parseFrame)
		.filter((frame) => frame && !frame.url.startsWith(OURS) && !/__contextpen/.test(frame.fn ?? ""));
	if (!frames.length) return null;
	const own = frames.find((frame) => !LIBRARY.test(frame.url));
	const site = own ?? frames[0];
	// An anonymous callback (a forEach's, a timer's) is named by the function of the page's it's in.
	const within = site.fn ? null : frames.slice(frames.indexOf(site) + 1).find((frame) => frame.fn && frame.url === site.url)?.fn;
	return { ...site, ...(within ? { within } : {}), ...(own ? {} : { library: true }) };
};

// --- Where calls come from, noted from the moment the kit loads -------------------------------------------------------

const stacks = new WeakMap();
/** Calls to element.animate() seen; past the first 2000, stacks are kept only while recording. */
const counted = { calls: 0, recording: false };
/** What early.js noted before the page's own scripts ran, where the page has it. */
const early = typeof window !== "undefined" ? window.__contextpenEarly : null;
/** Where in the page's code an animation was started, if it was started by a script. */
const siteOfAnimation = (animation) => {
	const stack = stacks.get(animation) ?? early?.stacks?.get(animation);
	return stack ? siteOf(stack) : null;
};
/** While recording: the page's requestAnimationFrame loops, by where they're called from. */
let loopsNow = null;
/**
 * Frames for the kit's own work (the recorder's reading, a review playing, ink being drawn): the browser's own
 * requestAnimationFrame, as early.js kept it from before the page's scripts, or, on a page without early.js, as it
 * was when the kit loaded. Never window.requestAnimationFrame as it is now: a review holds whatever is asked of that,
 * and the page (or a library of its: an error reporter, zone.js) may have put its own in its place, so a call that
 * comes through it can't be told from the page's.
 */
let frameOwn = (callback) => window.requestAnimationFrame(callback);
let cancelOwn = (id) => window.cancelAnimationFrame(id);
export const ownFrame = (callback) => frameOwn(callback);
export const cancelOwnFrame = (id) => cancelOwn(id);
/** Whether early.js holds the page's frames for a review (it has kept the browser's own for the kit), or the kit does. */
const earlyHolds = typeof early?.frame === "function" && typeof early?.cancel === "function";
/** Each canvas's kind of context ("2d", "webgl2"…), as early.js or the kit saw the page make it. */
const contexts = early?.contexts ?? new WeakMap();
export const contextOf = (canvas) => contexts.get(canvas) ?? null;

/** While a review holds the page still, without early.js: its requestAnimationFrame callbacks, waiting. */
let ownHeld = null;
let ownHeldId = 0;

// Loaded a second time in one page (from another address): the first one's frames serve.
if (typeof window !== "undefined" && typeof window.__contextpenRecorder?.frame === "function") {
	frameOwn = window.__contextpenRecorder.frame;
	cancelOwn = window.__contextpenRecorder.cancel;
}
if (typeof window !== "undefined" && !window.__contextpenRecorder) {
	const animate = Element.prototype.animate;
	// early.js has wrapped it already, from before the page's scripts: its stacks serve.
	if (typeof animate === "function" && !early) {
		Element.prototype.animate = function __contextpenAnimate(...args) {
			const animation = animate.apply(this, args);
			counted.calls += 1;
			if (counted.calls > 2000 && !counted.recording) return animation;
			try {
				stacks.set(animation, new Error().stack);
			} catch {
				// A stack the browser won't give: the animation is recorded without its place in the code.
			}
			return animation;
		};
	}
	// Without early.js, the canvases the page makes from now on.
	if (!early && typeof HTMLCanvasElement !== "undefined") {
		const getContext = HTMLCanvasElement.prototype.getContext;
		HTMLCanvasElement.prototype.getContext = function __contextpenContext(kind, ...rest) {
			const context = getContext.call(this, kind, ...rest);
			if (context && !contexts.has(this)) contexts.set(this, String(kind));
			return context;
		};
	}
	const frame = window.requestAnimationFrame.bind(window);
	const cancel = window.cancelAnimationFrame.bind(window);
	frameOwn = earlyHolds ? early.frame : frame;
	cancelOwn = earlyHolds ? early.cancel : cancel;
	window.__contextpenRecorder = { frame: frameOwn, cancel: cancelOwn };
	// Whatever comes this way while a review holds the page is the page's: the kit asks ownFrame.
	window.requestAnimationFrame = function __contextpenFrame(callback) {
		if (ownHeld) {
			ownHeldId -= 1;
			ownHeld.set(ownHeldId, callback);
			return ownHeldId;
		}
		if (loopsNow) {
			const site = siteOf(new Error().stack);
			if (site) {
				const key = `${site.url}:${site.line}:${site.column}`;
				const loop = loopsNow.get(key);
				const t = performance.now();
				if (loop) {
					loop.last = t;
					loop.frames += 1;
				} else if (loopsNow.size < LIMITS.loops) loopsNow.set(key, { site, first: t, last: t, frames: 1 });
			}
		}
		return frame(callback);
	};
	window.cancelAnimationFrame = function __contextpenCancel(id) {
		if (ownHeld?.delete(id)) return;
		return cancel(id);
	};
}

/**
 * What an element carries while a review holds its CSS animations, and the rule that holds them. A CSS animation
 * paused by script would keep that play state for good, deaf to the page's own animation-play-state (a hover that
 * pauses it); held by a rule, it's the page's again once the rule goes.
 */
const HELD = "data-contextpen-review-held";
const HELD_RULE = `[${HELD}], [${HELD}]::before, [${HELD}]::after { animation-play-state: paused !important; }`;

const isCssAnimation = (animation) => typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation;

/**
 * The rule that holds CSS animations, put where it reaches an element: the page's head, or the shadow root the
 * element is in (a rule in the page doesn't reach in there). Gives what takes it away again, or null where it can't go.
 */
const holdRuleIn = (root) => {
	if (root === document) {
		const style = document.createElement("style");
		style.dataset.contextpen = "held";
		style.textContent = HELD_RULE;
		(document.head ?? document.documentElement).append(style);
		return () => style.remove();
	}
	if (typeof ShadowRoot === "undefined" || !(root instanceof ShadowRoot) || !Array.isArray(root.adoptedStyleSheets)) return null;
	try {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(HELD_RULE);
		root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
		return () => {
			root.adoptedStyleSheets = root.adoptedStyleSheets.filter((one) => one !== sheet);
		};
	} catch {
		return null;
	}
};

/**
 * Holds the page still while a recording is reviewed, so what shows is the recording and not the page running on:
 * its requestAnimationFrame loops wait (a three.js scene, GSAP, a script's own), its animations and videos pause.
 * The kit's own go on, and so does what follows the scroll. Gives back what lets the page go on, where it was. CSS
 * animations are held by a rule, so the page's own play state (a hover that pauses one) decides again after; what a
 * script made, a CSS animation a script paused or played (the rule can't reach it), and transitions, which have no
 * play state to take back, are paused themselves.
 */
export const holdPage = ({ isOurs }) => {
	let held = new Map();
	const hold = () => {
		held = new Map();
		if (earlyHolds) early.held = held;
		else ownHeld = held;
	};
	const unhold = () => {
		if (earlyHolds) early.held = null;
		else ownHeld = null;
		const waiting = [...held.values()];
		held.clear();
		for (const callback of waiting) frameOwn(callback);
	};
	hold();
	const paused = new Set();
	const videos = new Set();
	// The elements whose CSS animations are held, and, for each root the rule went in, what takes it out.
	const marked = new Set();
	const rules = new Map();
	/**
	 * Holds a CSS animation by the rule, and says whether that held it. One whose play state a script set (it paused
	 * or played it) no longer follows animation-play-state, so the rule can't: that one is paused by script instead.
	 */
	const holdCss = (animation, target) => {
		const root = target.getRootNode?.() ?? document;
		if (!rules.has(root)) rules.set(root, holdRuleIn(root));
		if (!rules.get(root)) return false;
		if (!target.hasAttribute(HELD)) target.setAttribute(HELD, "");
		marked.add(target);
		// Asked of a CSS animation, its play state takes in the rule just put on its element.
		return animation.playState !== "running";
	};
	const still = ({ all = false } = {}) => {
		for (const animation of document.getAnimations()) {
			const target = animation.effect?.target;
			// One that follows the scroll goes on following it: it isn't replayed, and the page may be scrolled.
			const scroll = animation.timeline && animation.timeline !== document.timeline;
			if (scroll || animation.id === REPLAY || animation.playState !== "running" || (target && isOurs(target))) continue;
			// Once held, what starts and ends (a reveal as the page scrolls, a hover's transition) plays out: only
			// what would run on without end is held.
			if (!all && Number.isFinite(animation.effect?.getComputedTiming?.().endTime)) continue;
			if (target && isCssAnimation(animation) && holdCss(animation, target)) continue;
			animation.pause();
			paused.add(animation);
		}
		for (const video of document.querySelectorAll("video")) {
			if (video.paused || isOurs(video) || video.closest("[data-contextpen]")) continue;
			video.pause();
			videos.add(video);
		}
	};
	still({ all: true });
	// What starts while it's held without end (a loop a hover starts) is held too.
	const timer = setInterval(still, 300);
	return () => {
		clearInterval(timer);
		unhold();
		for (const element of marked) element.removeAttribute(HELD);
		for (const release of rules.values()) release?.();
		for (const animation of paused) {
			try {
				if (animation.playState === "paused") animation.play();
			} catch {
				// Gone from the page meanwhile.
			}
		}
		for (const video of videos) video.play().catch(() => {});
	};
};

// --- Reading values ---------------------------------------------------------------------------------------------------

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

/** A transform's matrix as its parts: where it moved, how big across and up and down, how turned. */
const matrixParts = (a, b, c, d, tx, ty) => ({
	tx: round(tx),
	ty: round(ty),
	scale: round(Math.hypot(a, b), 3),
	scaleY: round(Math.hypot(c, d), 3),
	rotate: round((Math.atan2(b, a) * 180) / Math.PI, 1),
});

/** A computed transform as its parts: where it moved, how big (scale across, scaleY up and down), how turned. */
export const parseTransform = (value) => {
	const match = /^matrix(3d)?\(([^)]+)\)$/.exec(String(value ?? "").trim());
	if (!match) return { tx: 0, ty: 0, scale: 1, scaleY: 1, rotate: 0 };
	const n = match[2].split(",").map(Number);
	return match[1] ? matrixParts(n[0], n[1], n[4], n[5], n[12], n[13]) : matrixParts(n[0], n[1], n[2], n[3], n[4], n[5]);
};

/** The parts of a translate, rotate or scale value, a calc() kept whole. */
const wordsOf = (value) => String(value ?? "").match(/calc\((?:[^()]|\([^()]*\))*\)|\S+/g) ?? [];

/** A length of the translate property in px: px as they are, a percentage of the element's box, or a calc() of both. */
const lengthOf = (text, size) => {
	let total = 0;
	for (const [, sign, number, unit] of String(text ?? "0").matchAll(/([+-])?\s*(\d*\.?\d+(?:e[+-]?\d+)?)(px|%)?/gi)) {
		const value = Number(number) * (sign === "-" ? -1 : 1);
		total += unit === "%" ? (value / 100) * size : value;
	}
	return Number.isFinite(total) ? total : 0;
};

const ANGLES = { deg: 1, turn: 360, rad: 180 / Math.PI, grad: 0.9 };
const degreesOf = (text) => {
	const match = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)(deg|turn|rad|grad)?$/i.exec(String(text ?? "").trim());
	const degrees = match ? Number(match[1]) * ANGLES[(match[2] ?? "deg").toLowerCase()] : 0;
	return Number.isFinite(degrees) ? degrees : 0;
};

const factorOf = (text, fallback) => {
	const value = String(text ?? "").endsWith("%") ? parseFloat(text) / 100 : parseFloat(text);
	return Number.isFinite(value) ? value : fallback;
};

/**
 * Where an element's transforms put it, as the browser composes them: the translate, rotate and scale properties
 * (as Tailwind writes them), then its transform.
 */
const transformOf = (element, style) => {
	const none = (value) => !value || value === "none";
	if ((none(style.translate) && none(style.rotate) && none(style.scale)) || typeof DOMMatrix === "undefined") return parseTransform(style.transform);
	try {
		let matrix = new DOMMatrix();
		if (!none(style.translate)) {
			const [x, y, z] = wordsOf(style.translate);
			matrix = matrix.translate(lengthOf(x, element.offsetWidth ?? 0), lengthOf(y, element.offsetHeight ?? 0), lengthOf(z, 0));
		}
		if (!none(style.rotate)) {
			const parts = wordsOf(style.rotate);
			const axis = parts.length === 4 ? parts.slice(0, 3).map((part) => factorOf(part, 0)) : ({ x: [1, 0, 0], y: [0, 1, 0] }[parts[0]] ?? [0, 0, 1]);
			matrix = matrix.rotateAxisAngle(axis[0], axis[1], axis[2], degreesOf(parts.at(-1)));
		}
		if (!none(style.scale)) {
			const [x, y, z] = wordsOf(style.scale);
			const across = factorOf(x, 1);
			matrix = matrix.scale(across, factorOf(y, across), factorOf(z, 1));
		}
		if (!none(style.transform)) matrix = matrix.multiply(new DOMMatrix(style.transform));
		const parts = matrixParts(matrix.m11, matrix.m12, matrix.m21, matrix.m22, matrix.m41, matrix.m42);
		return Object.values(parts).every(Number.isFinite) ? parts : parseTransform(style.transform);
	} catch {
		return parseTransform(style.transform);
	}
};

/**
 * A frame of an element: [t, translateX, translateY, scale (across), rotate, opacity, x, y, width, height, scaleY].
 * Where it is (x, y) is on the page, not the screen, so scrolling the page doesn't read as motion; for one fixed to
 * the screen (`place.fixed`), on the screen.
 */
const valuesOf = (element, t, place = null) => {
	const style = getComputedStyle(element);
	const { tx, ty, scale, scaleY, rotate } = transformOf(element, style);
	const box = element.getBoundingClientRect();
	const x = place?.fixed ? 0 : scrollX;
	const y = place?.fixed ? 0 : scrollY;
	return [round(t, 1), tx, ty, scale, rotate, round(Number(style.opacity), 3), round(box.left + x, 1), round(box.top + y, 1), round(box.width, 1), round(box.height, 1), scaleY];
};

/**
 * Whether an element moved between two frames: any of its values changed. Where it is doesn't count for one that
 * sticks as the page scrolls (a sticky header), which moves on the page while it stays on the screen.
 */
const movedBetween = (a, b, sticky = false) => a.slice(1).some((value, index) => !(sticky && (index === 5 || index === 6)) && Math.abs(value - b[index + 1]) >= 0.05);

/** Whether an element is fixed to the screen, or sticks as the page scrolls (itself, or what it's in). */
const placeOf = (element, known) => {
	if (!(element instanceof Element)) return { fixed: false, sticky: false };
	const cached = known.get(element);
	if (cached) return cached;
	const position = getComputedStyle(element).position;
	let place = { fixed: true, sticky: false };
	if (position !== "fixed") {
		const around = placeOf(element.parentElement ?? element.getRootNode?.().host ?? null, known);
		place = { fixed: around.fixed, sticky: position === "sticky" || around.sticky };
	}
	known.set(element, place);
	return place;
};

const sameValues = (a, b) => a && b && a.slice(1).every((value, index) => Math.abs(value - b[index + 1]) < 0.05);

const safeMatches = (element, selector) => {
	try {
		return element.matches(selector);
	} catch {
		return false;
	}
};

const sheetName = (sheet) => sheet.href ?? "a <style> in the page";

const names = (value) => String(value ?? "").split(",").map((part) => part.trim());

/**
 * The page's CSS that can set an animation or a transition, read once a recording: the rules that set one (each
 * selector read once), in the order the cascade has them, and the @keyframes by name. Made again when rules are
 * added or taken away (CSS-in-JS adds them as it goes); `known` keeps what was found for each element.
 */
let cssIndex = null;
const ruleCount = () => {
	let count = 0;
	for (const sheet of document.styleSheets) {
		try {
			count += sheet.cssRules.length;
		} catch {
			// Another site's stylesheet: its rules can't be read.
		}
	}
	return count;
};
const indexCss = () => {
	const count = ruleCount();
	if (cssIndex?.count === count) return cssIndex;
	const rules = [];
	const keyframes = new Map();
	const walk = (list, sheet) => {
		for (const rule of list) {
			if (rule.type === CSSRule.KEYFRAMES_RULE) {
				keyframes.set(rule.name, { file: sheetName(sheet), text: rule.cssText.slice(0, 600) });
				continue;
			}
			if (rule.cssRules && !rule.selectorText) walk(rule.cssRules, sheet);
			const selector = rule.selectorText;
			const style = rule.style;
			if (!selector || !style) continue;
			const animation = String(style.animation ?? "");
			const transition = String(style.transition ?? "");
			if (!style.animationName && !animation && !style.transitionProperty && !transition) continue;
			rules.push({ rule, selector, file: sheetName(sheet), animationNames: names(style.animationName), animation, transitionProperties: style.transitionProperty ? names(style.transitionProperty) : [], transition });
		}
	};
	for (const sheet of document.styleSheets) {
		let list;
		try {
			list = sheet.cssRules;
		} catch {
			continue;
		}
		walk(list, sheet);
	}
	cssIndex = { count, rules, keyframes, known: new WeakMap() };
	return cssIndex;
};

/** Whether a rule sets an animation (by its name) or a transition (of a property). */
const ruleSets = (entry, kind, name) =>
	kind === "animation"
		? entry.animationNames.includes(name) || entry.animation.includes(name)
		: Boolean(entry.transitionProperties.length || entry.transition) && (entry.transitionProperties.some((one) => one === name || one === "all") || entry.transition.includes(name));

/**
 * The CSS that sets an animation or a transition on an element: the rule (its selector and stylesheet) and, for an
 * animation, its @keyframes. The last matching rule stands in for the cascade's winner. Read as it starts, while the
 * element still has the classes that set it.
 */
const cssOf = (element, kind, name) => {
	const index = indexCss();
	const key = `${kind}:${name}:${element.getAttribute("class") ?? ""}`;
	let known = index.known.get(element);
	if (!known) index.known.set(element, (known = new Map()));
	if (!known.has(key)) {
		const found = {};
		if (kind === "animation" && index.keyframes.has(name)) found.keyframes = index.keyframes.get(name);
		for (const entry of index.rules) {
			if (!ruleSets(entry, kind, name) || !safeMatches(element, entry.selector)) continue;
			found.rule = { selector: entry.selector, file: entry.file, text: entry.rule.cssText.slice(0, 400) };
		}
		known.set(key, found);
	}
	const found = { ...known.get(key) };
	const inline = kind === "animation" ? element.style?.animationName : element.style?.transitionProperty;
	if (!found.rule && inline) found.rule = { selector: "the element's own style attribute", file: "the page" };
	return found.rule || found.keyframes ? found : null;
};

const kindOf = (animation) =>
	typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation
		? "css-animation"
		: typeof CSSTransition !== "undefined" && animation instanceof CSSTransition
			? "css-transition"
			: "web-animation";

const keyframesOf = (effect) =>
	effect
		.getKeyframes()
		.slice(0, LIMITS.keyframes)
		.map(({ offset, computedOffset, easing, composite: _composite, ...props }) => ({
			offset: round(computedOffset ?? offset ?? 0, 3),
			easing,
			props: Object.fromEntries(
				Object.entries(props)
					.filter(([, value]) => typeof value === "string" || typeof value === "number")
					.slice(0, LIMITS.props)
					.map(([key, value]) => [key, String(value).slice(0, 200)])
			),
		}));

// --- Naming what moved ------------------------------------------------------------------------------------------------

/** A CSS module's class ("BubboScene_sun___ij1n"): a component and its part, a name a person knows. */
const MODULE_CLASS = /^([A-Za-z][A-Za-z0-9]*)_([A-Za-z0-9-]+?)_{2,}[A-Za-z0-9_-]+$/;

/** A selector as short as names the element alone: its id, or a class only it has; else the kit's own. */
export const shortSelector = (element, fallback) => {
	const alone = (selector) => {
		try {
			return document.querySelectorAll(selector).length === 1 ? selector : null;
		} catch {
			return null;
		}
	};
	if (element.id) {
		const byId = alone(`#${CSS.escape(element.id)}`);
		if (byId) return byId;
	}
	// A module's class first; a utility class (Tailwind's hover:…, w-[2px]) seldom names one element.
	const classes = [...element.classList].filter((name) => !/[:/[\]]/.test(name)).sort((a, b) => Number(MODULE_CLASS.test(b)) - Number(MODULE_CLASS.test(a)));
	for (const name of classes.slice(0, 6)) {
		const byClass = alone(`.${CSS.escape(name)}`);
		if (byClass) return byClass;
	}
	return fallback;
};

/**
 * A name for an element with no words or label of its own ("the element"): its CSS module's part, and the labelled
 * thing it's in, so a list of what moved says what each one is.
 */
export const nameFor = (element, named, describe) => {
	if (named.human.includes('"')) return named.human;
	const module = [...element.classList].map((name) => MODULE_CLASS.exec(name)).find(Boolean);
	const name = module ? `${named.human} (${module[1]} ${module[2]})` : named.human;
	for (let parent = element.parentElement, depth = 0; parent && parent !== document.body && depth < 8; parent = parent.parentElement, depth += 1) {
		const around = describe(parent).human;
		if (around.includes('"')) return `${name} in ${around.length > 70 ? `${around.slice(0, 69)}…"` : around}`;
	}
	return name;
};

// --- A recording ----------------------------------------------------------------------------------------------------

/** Whether an animation follows the scroll (a scroll or view timeline, as Motion's useScroll makes), not time. */
const followsScroll = (animation) =>
	Boolean(animation.timeline && animation.timeline !== document.timeline && !(typeof DocumentTimeline !== "undefined" && animation.timeline instanceof DocumentTimeline));

/**
 * The recorder for a page. `isOurs` says what's the kit's own (left out); `describe` names an element as the kit
 * does ({ human, selector }).
 */
export const createRecorder = ({ isOurs, describe }) => {
	let session = null;

	const placeFor = (element) => placeOf(element, session.places);

	/** An element with no slot left for its frames: counted once, so the recording can say how many. */
	const dropElement = (element) => {
		if (session.droppedElements.has(element)) return;
		session.droppedElements.add(element);
		session.dropped.elements += 1;
	};

	/**
	 * A slot for an element an animation moves, made by letting go of one a script moved but whose frames the
	 * recording had no room to keep: counted with the elements left out, and not watched again.
	 */
	const makeRoom = () => {
		for (const [element, entry] of session.elements) {
			if (!entry.scriptOnly || entry.samples.length > 1) continue;
			session.elements.delete(element);
			session.sampled.delete(element);
			dropElement(element);
			return true;
		}
		return false;
	};

	/**
	 * An element's slot, for its frames. One an animation moves may take any; one only a script moves leaves the last
	 * few for those. Null when there's no slot for it.
	 */
	const elementId = (element, pseudo = null, { animated = true } = {}) => {
		const known = session.elements.get(element);
		if (known) {
			if (animated) known.scriptOnly = false;
			return known.id;
		}
		const room = animated ? LIMITS.elements : LIMITS.elements - LIMITS.forAnimations;
		if (session.elements.size >= room && !(animated && makeRoom())) {
			dropElement(element);
			return null;
		}
		const named = describe(element);
		const selector = shortSelector(element, named.selector);
		const place = placeFor(element);
		session.nextElement += 1;
		const entry = {
			id: `e${session.nextElement}`,
			name: `${nameFor(element, named, describe)}${pseudo ? ` (its ${pseudo})` : ""}`,
			selector,
			// The kit's own selector for it too: a mark drawn on it carries that one.
			...(named.selector && named.selector !== selector ? { path: named.selector } : {}),
			// What a check names it by: its tag, classes and id.
			tag: element.tagName.toLowerCase(),
			classes: [...element.classList].slice(0, 12),
			...(element.id ? { domId: element.id } : {}),
			...(place.fixed ? { fixed: true } : {}),
			...(place.sticky ? { sticky: true } : {}),
			samples: [],
			scriptOnly: !animated,
			ref: element,
		};
		session.elements.set(element, entry);
		return entry.id;
	};

	/**
	 * An element an animation moves that has no slot: still named, so the words and the review can say which. Named
	 * once, however many animations it has (a busy page starts hundreds on one element), as naming it takes some work.
	 */
	const targetOf = (element, pseudo) => {
		let known = session.targets.get(element);
		if (!known) session.targets.set(element, (known = new Map()));
		const key = pseudo ?? "";
		if (known.has(key)) return known.get(key);
		const named = describe(element);
		const selector = shortSelector(element, named.selector);
		const target = {
			name: `${nameFor(element, named, describe)}${pseudo ? ` (its ${pseudo})` : ""}`,
			selector,
			...(named.selector && named.selector !== selector ? { path: named.selector } : {}),
			tag: element.tagName.toLowerCase(),
			classes: [...element.classList].slice(0, 12),
			...(element.id ? { domId: element.id } : {}),
		};
		known.set(key, target);
		return target;
	};

	/** When an animation started, for the recording, and how it's timed. */
	const timingOf = (animation, t) => {
		const effect = animation.effect;
		const timing = effect.getTiming();
		const rate = Math.abs(animation.playbackRate || 1);
		// One that follows the scroll starts, for the recording, when it's first seen. One whose start isn't settled yet
		// (playing again after a pause, it gets one at the next frame) started as long ago as it has played.
		const start = followsScroll(animation)
			? t
			: typeof animation.startTime === "number"
				? animation.startTime - session.t0
				: typeof animation.currentTime === "number"
					? t - animation.currentTime / rate
					: t;
		return {
			start: round(start, 1),
			end: null,
			lastSeen: t,
			duration: typeof timing.duration === "number" ? timing.duration : 0,
			delay: timing.delay ?? 0,
			endDelay: timing.endDelay ?? 0,
			iterations: Number.isFinite(timing.iterations) ? timing.iterations : "infinite",
			direction: timing.direction ?? "normal",
			easing: timing.easing ?? "linear",
			fill: timing.fill ?? "auto",
			playbackRate: animation.playbackRate ?? 1,
			keyframes: keyframesOf(effect),
		};
	};

	const register = (animation, target, t) => {
		const effect = animation.effect;
		const kind = kindOf(animation);
		const name = kind === "css-animation" ? animation.animationName : kind === "css-transition" ? animation.transitionProperty : animation.id || null;
		const scroll = followsScroll(animation);
		const element = elementId(target, effect.pseudoElement);
		return {
			kind,
			name,
			element,
			...(element ? {} : { target: targetOf(target, effect.pseudoElement) }),
			pseudo: effect.pseudoElement ?? null,
			...timingOf(animation, t),
			css: kind === "web-animation" ? null : cssOf(target, kind === "css-animation" ? "animation" : "transition", name),
			site: siteOfAnimation(animation),
			...(scroll ? { scroll: true } : {}),
			ref: animation,
			node: target,
		};
	};

	const hold = (animation, record, run) => {
		const held = { record, run };
		session.animations.set(animation, held);
		return held;
	};

	/**
	 * An animation seen for the first time: a record of its own, or, for a transition turned back or run again (a
	 * hover in and out), a run of the record its property already has on that element. Null when the recording is
	 * full, which it counts.
	 */
	const admit = (animation, target, t) => {
		const transition = kindOf(animation) === "css-transition";
		const key = transition ? `${animation.effect.pseudoElement ?? ""}|${animation.transitionProperty}` : null;
		const earlier = transition ? session.transitions.get(target)?.get(key) : null;
		if (earlier && (earlier.runs?.length ?? 0) < LIMITS.runs) {
			const run = { ...timingOf(animation, t), ref: animation };
			earlier.runs = [...(earlier.runs ?? []), run];
			return hold(animation, earlier, run);
		}
		if (session.records.length >= LIMITS.animations) {
			session.skipped.add(animation);
			session.dropped.animations += 1;
			return null;
		}
		const record = register(animation, target, t);
		session.records.push(record);
		if (transition) {
			if (!session.transitions.has(target)) session.transitions.set(target, new Map());
			session.transitions.get(target).set(key, record);
		}
		return hold(animation, record, record);
	};

	/** An animation over before the recording's start (one that holds its last frame, fill: forwards): not of this. */
	const endedBefore = (animation) => {
		if (animation.playState !== "finished" || typeof animation.startTime !== "number") return false;
		const endTime = animation.effect.getComputedTiming().endTime ?? 0;
		return animation.startTime - session.t0 + endTime / Math.abs(animation.playbackRate || 1) < 0;
	};

	/**
	 * A frame of an element, kept where it differs from the one read before. With no room left, a frame that differs is
	 * counted as dropped: the count is of motion the recording lost, not of frames in which nothing moved.
	 */
	const keep = (entry, values) => {
		if (sameValues(values, entry.last)) return;
		entry.last = values;
		if (entry.samples.length >= LIMITS.samples || session.sampleCount >= LIMITS.allSamples) {
			session.dropped.samples += 1;
			return;
		}
		entry.samples.push(values);
		session.sampleCount += 1;
	};
	const sample = (element, t) => {
		const entry = session.elements.get(element);
		if (!entry || !element.isConnected) return;
		keep(entry, valuesOf(element, t, entry));
	};

	/**
	 * Elements a script set the style of, read as they change: one that's seen to move gets a slot, and its frames
	 * from its first reading; one whose style changes without moving it (a cursor, a colour) never takes a slot. At
	 * most `reads` a frame; the rest are read at the next.
	 */
	const watchCandidates = (t) => {
		let reads = 0;
		for (const element of session.dirty) {
			if (reads >= LIMITS.reads) break;
			session.dirty.delete(element);
			const candidate = session.candidates.get(element);
			if (!candidate) continue;
			// Gone from the page, or with a slot of its own now (an animation of it was seen): no longer watched so.
			if (!element.isConnected || session.elements.has(element)) {
				session.candidates.delete(element);
				continue;
			}
			reads += 1;
			candidate.place ??= placeFor(element);
			const values = valuesOf(element, t, candidate.place);
			if (!candidate.first) {
				candidate.first = values;
				continue;
			}
			if (!movedBetween(candidate.first, values, candidate.place.sticky)) continue;
			session.candidates.delete(element);
			if (!elementId(element, null, { animated: false })) continue;
			const entry = session.elements.get(element);
			session.sampled.add(element);
			keep(entry, candidate.first);
			keep(entry, values);
		}
	};

	/** What's moving now, read once: from a frame, or from a timer while the page is hidden and gets no frames. */
	const look = (now, { fromFrame }) => {
		const hidden = document.visibilityState === "hidden";
		if (hidden) session.wasHidden = true;
		const t = now - session.t0;
		const seen = new Set();
		for (const animation of document.getAnimations()) {
			const target = animation.effect?.target;
			// The kit's own, and a review replaying an earlier recording, aren't the page's motion.
			if (!target || isOurs(target) || animation.id === REPLAY) continue;
			let held = session.animations.get(animation);
			if (!held) {
				if (session.skipped.has(animation) || endedBefore(animation)) continue;
				held = admit(animation, target, t);
				if (!held) continue;
			}
			held.run.lastSeen = t;
			seen.add(animation);
			if (held.record.element) session.sampled.add(target);
		}
		// An animation gone from the page has ended (a finished CSS animation or transition goes).
		for (const [animation, { run }] of session.animations) if (!seen.has(animation) && run.end === null) run.end = round(run.lastSeen, 1);
		watchCandidates(t);
		for (const element of session.sampled) sample(element, t);
		// Where the page was scrolled, as it changed: a review scrolls it there again.
		const lastScroll = session.scroll.at(-1);
		if (session.scroll.length < LIMITS.scroll && (!lastScroll || Math.abs(lastScroll[1] - scrollX) >= 1 || Math.abs(lastScroll[2] - scrollY) >= 1)) {
			session.scroll.push([round(t, 1), round(scrollX, 0), round(scrollY, 0)]);
		}
		if (!fromFrame) return;
		// A gap between frames is a slow frame only while the page is in sight: hidden, it gets none.
		if (!hidden && !session.reportsLongFrames && session.lastFrame !== null && now - session.lastFrame > 50 && session.longFrames.length < LIMITS.longFrames) {
			session.longFrames.push({ at: round(session.lastFrame - session.t0, 1), duration: round(now - session.lastFrame, 1), scripts: [] });
		}
		session.lastFrame = now;
	};
	const tick = (now) => {
		if (!session) return;
		look(now, { fromFrame: true });
		frameOwn(tick);
	};

	/** Starts recording: from the page's start (just after a reload) or from now. */
	const start = ({ fromStart = false } = {}) => {
		if (session) return;
		const began = performance.now();
		session = {
			t0: fromStart ? 0 : began,
			fromStart,
			began,
			// Each animation seen: its record, and its run of that record (the record itself, but for a transition
			// turned back or run again).
			animations: new Map(),
			records: [],
			// Each element's transitions, by pseudo-element and property: where a transition run again is kept.
			transitions: new WeakMap(),
			skipped: new WeakSet(),
			elements: new Map(),
			nextElement: 0,
			sampled: new Set(),
			// Elements a script set the style of, with their first reading, until they move; those changed since.
			candidates: new Map(),
			dirty: new Set(),
			places: new WeakMap(),
			// What didn't fit: animations past the limit, elements with no slot, frames past the limit.
			dropped: { animations: 0, elements: 0, samples: 0 },
			droppedElements: new WeakSet(),
			// How an element with no slot is named, by its pseudo-element (or none).
			targets: new WeakMap(),
			longFrames: [],
			shifts: [],
			scroll: [],
			loops: new Map(),
			lastFrame: null,
			observers: [],
			reportsLongFrames: false,
			sampleCount: 0,
			wasHidden: document.visibilityState === "hidden",
			// Hidden (a background tab, a pane out of sight), the page gets no frames: a timer looks instead.
			timer: setInterval(() => {
				if (session && document.visibilityState === "hidden") look(performance.now(), { fromFrame: false });
			}, 100),
		};
		loopsNow = session.loops;
		// The page's CSS is read afresh for each recording.
		cssIndex = null;
		counted.recording = true;
		if (early) early.recording = true;
		// From the page's start: what early.js saw animate before the kit loaded, those already over included.
		if (fromStart && early?.seen) {
			for (const [animation, lastSeen] of early.seen) {
				const target = animation.effect?.target;
				if (!target || isOurs(target) || animation.id === REPLAY || session.animations.has(animation)) continue;
				const held = admit(animation, target, lastSeen);
				if (!held) continue;
				held.run.lastSeen = lastSeen;
				// Its element is read from now on, as one an animation moves is, though the animation is over: a script
				// may move it next.
				if (held.record.element) session.sampled.add(target);
			}
		}
		if (early) early.seen = null;
		// What a script moves by setting its style: watched from here on, like what animates, once it's seen to move.
		const mutations = new MutationObserver((records) => {
			if (!session) return;
			for (const record of records) {
				const element = record.target;
				// One with a slot is read every frame already; one that found no slot finds none later, so isn't read again.
				if (!(element instanceof Element) || session.sampled.has(element) || session.droppedElements.has(element) || isOurs(element)) continue;
				if (!session.candidates.has(element)) {
					// Full, the one watched longest without moving makes way.
					if (session.candidates.size >= LIMITS.candidates) {
						const oldest = session.candidates.keys().next().value;
						session.candidates.delete(oldest);
						session.dirty.delete(oldest);
					}
					session.candidates.set(element, { first: null, place: null });
				}
				session.dirty.add(element);
			}
		});
		mutations.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["style"] });
		session.observers.push(mutations);
		const types = typeof PerformanceObserver !== "undefined" ? PerformanceObserver.supportedEntryTypes ?? [] : [];
		if (types.includes("long-animation-frame")) {
			session.reportsLongFrames = true;
			const frames = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					if (!session || session.longFrames.length >= LIMITS.longFrames) continue;
					// A frame the kit itself held up (loading, or its own work) isn't the page's.
					const ours = (entry.scripts ?? []).filter((script) => String(script.sourceURL ?? "").startsWith(OURS)).reduce((sum, script) => sum + script.duration, 0);
					if (ours >= entry.duration / 2) continue;
					session.longFrames.push({
						at: round(entry.startTime - session.t0, 1),
						duration: round(entry.duration, 1),
						scripts: (entry.scripts ?? [])
							.filter((script) => script.sourceURL && !script.sourceURL.startsWith(OURS))
							.slice(0, 4)
							.map((script) => ({ url: script.sourceURL, fn: script.sourceFunctionName || null, duration: round(script.duration, 1), invoker: String(script.invoker ?? "").slice(0, 120) })),
					});
				}
			});
			frames.observe({ type: "long-animation-frame", buffered: fromStart });
			session.observers.push(frames);
		}
		if (types.includes("layout-shift")) {
			const shifts = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					// A shift too small to see (it rounds to nothing) isn't worth a line.
					if (!session || entry.hadRecentInput || entry.value < 0.001 || session.shifts.length >= LIMITS.shifts) continue;
					const nodes = (entry.sources ?? []).map((source) => source.node).filter((node) => node instanceof Element);
					const theirs = nodes.filter((node) => !isOurs(node));
					// What only the kit moved (a toast, the review) isn't the page's shift.
					if (nodes.length && !theirs.length) continue;
					const moved = theirs.slice(0, 3).map((node) => describe(node).human);
					session.shifts.push({ at: round(entry.startTime - session.t0, 1), value: round(entry.value, 3), elements: moved });
				}
			});
			shifts.observe({ type: "layout-shift", buffered: fromStart });
			session.observers.push(shifts);
		}
		frameOwn(tick);
	};

	/**
	 * Stops, and gives the recording: `trace` is plain data for the hub; `live` keeps what's needed to replay it in
	 * this page (the animations and elements themselves).
	 */
	const stop = () => {
		if (!session) return null;
		const now = performance.now();
		const done = session;
		session = null;
		loopsNow = null;
		counted.recording = false;
		if (early) early.recording = false;
		for (const observer of done.observers) observer.disconnect();
		clearInterval(done.timer);
		cssIndex = null;
		const duration = now - done.t0;
		/**
		 * Where a run ended. A finite animation ends when its timing says, if it ended in the recording; one gone well
		 * before that was cut short (a transition turned back halfway, an animation cancelled), and ends where it was
		 * last seen. One that follows the scroll has no end in time.
		 */
		const ending = (run, scroll) => {
			const total = run.delay + run.duration * (run.iterations === "infinite" ? Infinity : run.iterations) + run.endDelay;
			const planned = run.start + total / Math.abs(run.playbackRate || 1);
			if (scroll) return { end: run.end };
			if (run.end !== null && Number.isFinite(planned) && planned - run.end > 50) return { end: run.end, cut: true };
			if (Number.isFinite(planned) && planned <= duration) return { end: round(planned, 1) };
			return { end: run.end };
		};
		// In the order they started: the trace and the replay share it, an animation's index the same in both.
		const records = [...done.records].sort((a, b) => a.start - b.start);
		const animations = records.map((record) => {
			const { ref: _ref, node: _node, lastSeen: _lastSeen, runs, ...kept } = record;
			Object.assign(kept, ending(record, record.scroll));
			// A transition's later runs: when each went, and from where to where.
			if (runs?.length) {
				kept.runs = runs.map((run) => ({
					start: run.start,
					...ending(run, false),
					duration: run.duration,
					delay: run.delay,
					easing: run.easing,
					keyframes: run.keyframes,
				}));
			}
			return kept;
		});
		const elements = [...done.elements.values()].map(({ ref: _ref, scriptOnly: _scriptOnly, last: _last, ...kept }) => kept);
		const animated = new Set(animations.map((animation) => animation.element));
		// Moved by a script: its values changed, not only where it was on the screen as the page scrolled.
		const moved = (element) => element.samples.some((values) => movedBetween(element.samples[0], values, element.sticky));
		const dropped = Object.values(done.dropped).some(Boolean) ? { ...done.dropped } : null;
		const trace = {
			version: 1,
			url: location.href,
			title: document.title,
			fromStart: done.fromStart,
			duration: round(duration, 1),
			// Before this, a recording from the page's start knows what animated, but not frame by frame how.
			sampledFrom: round(done.began - done.t0, 1),
			reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
			...(done.wasHidden ? { hidden: true } : {}),
			animations,
			scripted: elements.filter((element) => !animated.has(element.id) && moved(element)).map((element) => element.id),
			loops: [...done.loops.values()].map((loop) => ({ site: loop.site, from: round(loop.first - done.t0, 1), to: round(loop.last - done.t0, 1), frames: loop.frames })),
			longFrames: done.longFrames,
			shifts: done.shifts,
			scroll: done.scroll,
			// What the recording's limits left out: counted, so the words and the review can say so.
			...(dropped ? { dropped } : {}),
			// Last: the frames are the bulk, and a recording cut short for size loses those before the rest.
			elements,
		};
		const live = {
			// Each animation's element, a slot for its frames or not: the replay plays it there.
			animations: records.map((record) => ({ ref: record.ref, element: record.node ?? null })),
			elements: new Map([...done.elements.values()].map((entry) => [entry.id, entry.ref])),
		};
		return { trace, live };
	};

	return { start, stop, isRecording: () => Boolean(session), elapsed: () => (session ? performance.now() - session.began : 0) };
};
