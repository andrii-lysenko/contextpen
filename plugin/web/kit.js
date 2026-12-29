/**
 * ContextPen's kit: the layer a page carries so a person can mark it up for Claude, and Claude can draw back.
 *
 * The person draws (a pen, an arrow, a box, a note); each stroke is read from the page's own layout into
 * words — "circled the button "Book a free trial"" — numbered, given a note if they like, and sent to the hub,
 * where it waits to go with their next message to Claude, or goes at once with Send. Claude's commands arrive
 * over a WebSocket: a pencil flies in, draws by hand round what it means, and leaves a label. Ink lives in the
 * page, so it scrolls with what it marks. Everything the kit shows sits in a shadow root, out of the page's
 * styles.
 */
import {
	arrowAlong,
	arrowBetween,
	boxPolygon,
	centerOf,
	classifyStroke,
	densify,
	encloses,
	freehand,
	holds,
	inkStroke,
	insidePolygon,
	isFlat,
	markVerb,
	outlinePath,
	PENS,
	partialLine,
	regionWords,
	seedOf,
	simplify,
	spline,
	strokeBox,
	subpaths,
	unionBox,
} from "./engine.js";
import { ORBIT_CSS, orbitSvg, setOrbitState, swingOrbit } from "./orbit.js";
import { createCanvasFilm, filmPicture, sheetTimes } from "./canvas-film.js";
import { cancelOwnFrame, contextOf, createRecorder, nameFor, ownFrame, shortSelector } from "./recorder.js";
import { createHold } from "./states.js";
import { createThreeWatch } from "./three-scene.js";

const SCRIPT = new URL(import.meta.url);
const HUB = SCRIPT.origin;
const COLORS = { person: "#2563eb", claude: "#f52a65" };
const SVGNS = "http://www.w3.org/2000/svg";

/** Whether this page is one of the hub's own, where only its scripts run. */
const ON_HUB = location.origin === HUB;
/** The board in the page's own address counts only on the hub's own pages: an app's ?board=42 is the app's. */
const boardInAddress = ON_HUB ? new URLSearchParams(location.search).get("board") : null;

function createKit() {
	const state = {
		board: SCRIPT.searchParams.get("board") ?? boardInAddress,
		/** The board's secret, for a page on another origin than the hub's: shown on everything it sends. */
		secret: SCRIPT.searchParams.get("secret"),
		/** Who opened the board, as the hub says: "claude", or "page" for a page that carries the kit itself. */
		madeBy: null,
		/**
		 * Who presses Send here, as the hub says (see sendWayOf there). "page": the kit, on the hub's own pages. "frame":
		 * the hub's own button in a frame over the kit's, on a page that runs scripts of its own (the kit's Send there
		 * would be theirs to press too). "claude": no Send on the page; it's in Claude Code. Not known, on a page that
		 * isn't the hub's, until the hub has said.
		 */
		sendWay: ON_HUB ? "page" : null,
		/** Whether the board is in no project yet, as the hub says: its marks then reach no session (see NO_PROJECT). */
		noProject: false,
		/**
		 * The web address the board shows, as the hub says: a dev server's own on a live board, which this page shows
		 * from a port of the hub's (see pageAddress).
		 */
		page: null,
		/** Whether the hub has forgotten the board: the page then stops trying to reach it (see boardForgotten). */
		forgotten: false,
		tool: "pointer",
		locked: false,
		holding: false,
		drawing: null,
		connected: false,
		busy: 0,
		trayOpen: false,
		/** id → { mark, group, badge, note } */
		marks: new Map(),
		surfaces: [],
		handlers: new Map(),
		isVisible: () => true,
		refCount: 0,
		/** The highest mark number the board has given: the hub numbers marks, this guesses the next one. */
		seq: 0,
		/** Whether a Claude session has this page's project open, and is working. */
		claude: { listening: false, working: false },
		/** How many earlier marks the board keeps, and those loaded for the list. */
		history: 0,
		historyItems: [],
		historyOpen: false,
	};

	// --- Layers ------------------------------------------------------------------------------------------------

	const ink = document.createElementNS(SVGNS, "svg");
	ink.setAttribute("aria-hidden", "true");
	ink.setAttribute("data-contextpen", "ink");
	ink.style.cssText =
		"position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none;z-index:2147483000";
	const host = document.createElement("contextpen-layer");
	host.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483001";
	const root = host.attachShadow({ mode: "open" });
	root.innerHTML = `<style>${STYLE}${MORE_STYLE}${ORBIT_CSS}</style>
		<div class="layer"></div>
		<div class="layer handles"></div>
		<div class="capture"></div>
		<div class="hover"></div>
		<div class="toast" role="status"></div>
		<div class="drop" aria-hidden="true"><div><b>Drop to open in ContextPen</b><span>A video, a sound or a picture: it opens here, ready to mark up</span></div></div>
		<div class="caption" role="status"><span class="spark">${ICONS.spark}</span><span class="said"></span></div>
		<div class="offline" role="status" hidden>ContextPen isn't running. Your marks stay on this page and reach Claude once it's back: ask Claude to open this again, or type <code>/contextpen start</code> in Claude Code.</div>
		<nav class="versions" aria-label="Versions of this page" hidden></nav>
		<div class="held-pill" role="status" hidden><span class="words"></span><button type="button">Let go (F)</button></div>
		<div class="rec-menu" role="menu" aria-label="Record" hidden>
			<button type="button" role="menuitem" data-record="start"><b>From the start</b><span>Loads the page again and records from its start, until you press Stop (20 s at most)</span></button>
			<button type="button" role="menuitem" data-record="now"><b>From now</b><span>Do what moves (hover, click, scroll), then press Stop (20 s at most)</span></button>
		</div>
		<section class="tray" aria-label="Marks"></section>
		<section class="keys" aria-label="Keys" hidden>
			<header><b>Keys</b><span>Click the page first, so it has the keyboard</span></header>
			<div class="groups"></div>
			<h3 class="marking">Marking up</h3>
			<dl class="marking">
				<dt><kbd data-key="v">V</kbd> <kbd data-key="1">1</kbd></dt><dd>Pointer: click and scroll the page</dd>
				<dt><kbd data-key="p">P</kbd> <kbd data-key="2">2</kbd></dt><dd>Pen: circle, underline or point</dd>
				<dt>hold <kbd data-key="d">D</kbd></dt><dd>Draw while held, then back to the pointer</dd>
				<dt><kbd data-key="a">A</kbd> <kbd data-key="3">3</kbd></dt><dd>Arrow from one thing to another</dd>
				<dt><kbd data-key="r">R</kbd> <kbd data-key="4">4</kbd></dt><dd>Box round things (Shift: a square)</dd>
				<dt>drag an edge</dt><dd>Move a box or an arrow; its handles resize it</dd>
				<dt><kbd data-key="t">T</kbd> <kbd data-key="5">5</kbd></dt><dd>Text: type on the page</dd>
				<dt><kbd data-key="e">E</kbd> <kbd data-key="6">6</kbd></dt><dd>Eraser: rub out what it touches</dd>
				<dt><kbd data-key="x">X</kbd></dt><dd>Clear the page</dd>
				<dt><kbd>⌘</kbd> <kbd>Z</kbd></dt><dd>Undo: put back, or take back your last mark</dd>
				<dt data-send><kbd>⌘</kbd> <kbd>↵</kbd></dt><dd data-send>Send your marks to Claude now</dd>
				<dt><kbd>⌫</kbd></dt><dd>Erase the mark whose number you clicked, or the one you just drew while its note is empty</dd>
				<dt>hold <kbd>⌥</kbd></dt><dd>While typing a note: speak it, where the browser can</dd>
				<dt><kbd data-key="h">H</kbd></dt><dd>Hide or show the ink</dd>
				<dt><kbd data-key="f">F</kbd></dt><dd>Hold the hover (and focus) under the pointer, to mark that state; F again lets go</dd>
				<dt><kbd>Esc</kbd></dt><dd>Back to the pointer</dd>
				<dt><kbd data-key="?">?</kbd></dt><dd>These keys</dd>
			</dl>
		</section>
		<nav class="dock" aria-label="ContextPen">
			<button data-tool="pointer" title="Point and click (V or 1)" aria-label="Pointer" aria-keyshortcuts="V 1">${ICONS.pointer}<kbd>V</kbd></button>
			<button data-tool="pen" title="Pen: circle, underline, point (P or 2, or hold D)" aria-label="Pen" aria-keyshortcuts="P 2">${ICONS.pen}<kbd>P</kbd></button>
			<button data-tool="arrow" title="Arrow from one thing to another (A or 3)" aria-label="Arrow" aria-keyshortcuts="A 3">${ICONS.arrow}<kbd>A</kbd></button>
			<button data-tool="box" title="Box round things (R or 4; Shift for a square)" aria-label="Box" aria-keyshortcuts="R B 4">${ICONS.box}<kbd>R</kbd></button>
			<button data-tool="text" title="Type on the page (T or 5)" aria-label="Text" aria-keyshortcuts="T 5">${ICONS.note}<kbd>T</kbd></button>
			<button data-tool="eraser" title="Eraser: rub out what it touches (E or 6)" aria-label="Eraser" aria-keyshortcuts="E 6">${ICONS.eraser}<kbd>E</kbd></button>
			<span class="sep"></span>
			<button data-action="record" title="Record the page's motion, then comment on it" aria-label="Record" aria-pressed="false">${ICONS.record}<span class="rec-time" hidden></span></button>
			<button data-action="clear" title="Clear the page (X) · ⌘Z puts it back" aria-label="Clear the page" aria-keyshortcuts="X">${ICONS.trash}<kbd>X</kbd></button>
			<button data-action="tray" title="Your marks and Claude's" aria-label="Marks">${ICONS.list}<span class="count" hidden></span></button>
			<button data-action="keys" title="Keys (?)" aria-label="Keys" aria-keyshortcuts="?">${ICONS.help}</button>
			<span class="claude" title="Claude"><span class="dot"></span>${orbitSvg({ size: 15, state: "loading" })}Claude</span>
			${
				ON_HUB
					? `<button class="send" data-action="send" type="button" hidden aria-keyshortcuts="Meta+Enter">${ICONS.send}<span class="words">Send</span></button>`
					: `<span class="send" hidden>${ICONS.send}<span class="words">Send</span></span>`
			}
			<span class="gone" role="status" hidden><span class="words"></span><button type="button" data-action="reload">Reload</button></span>
		</nav>`;
	document.documentElement.append(ink, host);

	/** Whether the page under the kit is dark, from its own background; the OS setting only when it has none. */
	const pageIsDark = () => {
		for (const element of [document.body, document.documentElement]) {
			const match = /rgba?\(([^)]+)\)/.exec(getComputedStyle(element).backgroundColor);
			if (!match) continue;
			const [red, green, blue, alpha = 1] = match[1].split(",").map(Number);
			if (alpha < 0.5) continue;
			return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 < 0.45;
		}
		return matchMedia("(prefers-color-scheme: dark)").matches;
	};
	host.classList.toggle("dark", pageIsDark());

	const layer = root.querySelector(".layer");
	const handleLayer = root.querySelector(".handles");
	const capture = root.querySelector(".capture");
	const hover = root.querySelector(".hover");
	const tray = root.querySelector(".tray");
	const dock = root.querySelector(".dock");
	const caption = root.querySelector(".caption");
	const toastEl = root.querySelector(".toast");
	const keysCard = root.querySelector(".keys");
	const presence = root.querySelector(".claude");
	const sendButton = root.querySelector(".send");
	const offline = root.querySelector(".offline");
	const versionsBar = root.querySelector(".versions");
	root.host.style.setProperty("--person", COLORS.person);
	root.host.style.setProperty("--claude", COLORS.claude);

	// --- Small helpers ---------------------------------------------------------------------------------------

	const clean = (words, max = 80) => {
		const text = String(words ?? "")
			.replace(/\s+/g, " ")
			.trim();
		return text.length > max ? `${text.slice(0, max - 1)}…` : text;
	};
	/**
	 * A note's words as the person wrote them: the lines they made with Shift+Enter kept, each line's spaces collapsed,
	 * and at most one empty line between paragraphs. What a mark reads as stays one line (see clean).
	 */
	const cleanNote = (words, max = 1000) => {
		const text = String(words ?? "")
			.split(/\r?\n/)
			.map((line) => line.replace(/\s+/g, " ").trim())
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		return text.length > max ? `${text.slice(0, max - 1)}…` : text;
	};
	const svg = (tag, attributes = {}) => {
		const element = document.createElementNS(SVGNS, tag);
		for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
		return element;
	};
	const toDoc = (rect) => ({ x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height });
	/** Whether a box is made of numbers: one measured on something with no place (a hidden video) isn't. */
	const finiteBox = (box) => Boolean(box) && [box.x, box.y, box.width, box.height].every(Number.isFinite);
	const rectOf = (element) => {
		const rect = element.getBoundingClientRect();
		return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
	};
	const viewBounds = () => ({ x: scrollX, y: scrollY, width: innerWidth, height: innerHeight });
	/** A value kept between two others; where they cross (a note wider than its room), the low one wins. */
	const between = (value, low, high) => Math.max(low, Math.min(value, high));
	/** The page's own size, as it scrolls: what the kit shows on it adds nothing to that (see .layer in STYLE). */
	const pageBox = () => {
		const page = document.scrollingElement ?? document.documentElement;
		return { x: 0, y: 0, width: page.scrollWidth, height: page.scrollHeight };
	};
	/** The part of the page that shows in the window, less its scrollbars. */
	const seenBounds = () => ({
		x: scrollX,
		y: scrollY,
		width: Math.min(innerWidth, document.documentElement.clientWidth || innerWidth),
		height: Math.min(innerHeight, document.documentElement.clientHeight || innerHeight),
	});
	const isOurs = (node) =>
		node === host ||
		node === ink ||
		(node instanceof Node && ink.contains(node)) ||
		// A review's film over a canvas: the recorded frames shown in its place.
		(node instanceof Element && node.closest("[data-contextpen]") !== null);
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	/** Animations under way. A page that goes hidden gets no frames, so it finishes them at once. */
	const running = new Set();
	const frames = (duration, step) =>
		new Promise((resolve) => {
			if (document.hidden) {
				step(1);
				resolve();
				return;
			}
			const job = {
				finish: () => {
					if (!running.delete(job)) return;
					step(1);
					resolve();
				},
			};
			running.add(job);
			const start = performance.now();
			const tick = (now) => {
				if (!running.has(job)) return;
				const t = Math.min(1, (now - start) / duration);
				if (t >= 1) job.finish();
				else {
					step(t);
					ownFrame(tick);
				}
			};
			ownFrame(tick);
		});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) for (const job of [...running]) job.finish();
	});
	const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
	const easeOut = (t) => 1 - (1 - t) ** 3;
	const newMarkId = () => `m_${Math.random().toString(36).slice(2, 10)}`;
	/** A new mark's number until the hub gives it its own (the same, unless another page took it first). */
	const nextNumber = () => {
		state.seq = Math.max(state.seq, ...[...state.marks.values()].map((entry) => entry.mark.n)) + 1;
		return state.seq;
	};
	/** What the hub asks of a page on another origin: the board's secret, on every request. */
	const secretHeaders = () => (state.secret ? { "x-contextpen-secret": state.secret } : {});
	const secretParam = () => (state.secret ? `&secret=${encodeURIComponent(state.secret)}` : "");
	/**
	 * A call to the hub, answered with what it said, its `httpStatus`, and `refused` when the hub turned it down (its
	 * `error` says why). Not `status`: a mark's answer has a status of its own. Out of reach, it answers
	 * { offline: true } rather than throwing.
	 */
	const post = (path, body, method = "POST") =>
		fetch(`${HUB}${path}`, {
			method,
			headers: { "content-type": "application/json", ...secretHeaders() },
			body: body === undefined ? undefined : JSON.stringify(body),
		}).then(
			async (response) => ({ ...(await response.json().catch(() => ({}))), httpStatus: response.status, refused: !response.ok }),
			() => ({ offline: true })
		);

	// --- Reading the page: what an element is, in words ----------------------------------------------------------

	const INTERACTIVE =
		"a[href],button,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],summary,label,input,select,textarea";
	const BLOCKS =
		"img,svg,video,audio,canvas,picture,h1,h2,h3,h4,h5,h6,p,li,dt,dd,td,th,blockquote,figcaption,figure,[data-ink-name]";
	const CONTAINERS = "article,section,aside,nav,header,footer,form,table,ul,ol,dl,[data-ink-card]";

	/**
	 * Canvases a review shows its film over, in their place (see recording-review.js): see-through meanwhile, but what
	 * shows there is theirs, and a stroke on one still reads it and carries its frames.
	 */
	const filmCovered = new WeakSet();
	const isVisible = (element) => {
		if (filmCovered.has(element)) return true;
		const style = getComputedStyle(element);
		return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05;
	};

	const cardCache = new WeakMap();
	/** A div that reads as a thing of its own: a card, a panel — something with an edge or a fill. */
	const isCardLike = (element, rect) => {
		if (cardCache.has(element)) return cardCache.get(element);
		let answer = false;
		if (rect.width >= 60 && rect.height >= 32 && rect.width * rect.height < innerWidth * innerHeight * 0.6) {
			const style = getComputedStyle(element);
			const filled = !/rgba\(0, 0, 0, 0\)|transparent/.test(style.backgroundColor);
			const edged = parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none";
			const lifted = style.boxShadow !== "none";
			answer = filled || edged || lifted;
		}
		cardCache.set(element, answer);
		return answer;
	};

	/** The thing a person most likely means at an element: the button round an icon, the heading round a word. */
	const meant = (element) => {
		if (!element || !(element instanceof Element)) return null;
		return (
			element.closest(INTERACTIVE) ??
			element.closest("[data-ink-name]") ??
			element.closest(BLOCKS) ??
			element.closest(CONTAINERS) ??
			element
		);
	};

	/** What an ARIA role makes an element, in a mark's words. */
	const ARIA_ROLES = {
		link: "link",
		button: "button",
		tab: "tab",
		switch: "switch",
		checkbox: "checkbox",
		menuitemcheckbox: "checkbox",
		radio: "radio option",
		menuitemradio: "radio option",
		menuitem: "menu item",
		combobox: "dropdown",
		listbox: "list box",
		slider: "slider",
		textbox: "field",
		searchbox: "search field",
		img: "image",
		heading: "heading",
	};
	/** What an input's type makes it; any other type is a field. */
	const INPUT_ROLES = {
		checkbox: "checkbox",
		radio: "radio option",
		range: "slider",
		submit: "button",
		button: "button",
		reset: "button",
		image: "button",
		file: "file picker",
		password: "password field",
		search: "search field",
	};
	/** Inputs whose value is the caption they show: the only fields named by what's in them. */
	const CAPTIONED = new Set(["submit", "button", "reset"]);
	/** Inputs a person types into, which a mark says are empty or filled, never what's in them. */
	const TYPED = /^(text|search|email|url|tel|number|password|date|datetime-local|month|week|time)$/;

	/**
	 * A field that holds a secret: a password, a card's details, a one-time code, a hidden token. What's typed in one
	 * is never read, not even into a label.
	 */
	const isSecretField = (element) => {
		if (!(element instanceof Element)) return false;
		const tag = element.tagName.toLowerCase();
		if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
		const type = (element.getAttribute("type") ?? "").toLowerCase();
		if (tag === "input" && (type === "password" || type === "hidden")) return true;
		const autocomplete = (element.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
		if (autocomplete.some((token) => /^(cc-|current-password$|new-password$|one-time-code$)/.test(token))) return true;
		return /pass|pwd|secret|token|otp|cvc|cvv|card/i.test(`${element.getAttribute("name") ?? ""} ${element.id}`);
	};

	const roleOf = (element) => {
		const tag = element.tagName.toLowerCase();
		const role = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0].toLowerCase();
		if (element.hasAttribute("data-ink-role")) return element.getAttribute("data-ink-role");
		if (ARIA_ROLES[role]) return ARIA_ROLES[role];
		if (tag === "a") return "link";
		if (tag === "button" || tag === "summary") return "button";
		if (/^h[1-6]$/.test(tag)) return "heading";
		if (tag === "img" || tag === "picture") return "image";
		if (tag === "svg" || tag === "canvas") return "picture";
		if (tag === "video") return "video";
		if (tag === "audio") return "audio player";
		if (tag === "input") return INPUT_ROLES[element.type] ?? "field";
		if (tag === "select") return "dropdown";
		if (tag === "textarea") return "text box";
		if (tag === "label") return "label";
		if (tag === "li") return "list item";
		if (tag === "td" || tag === "th") return "cell";
		if (tag === "table") return "table";
		if (["p", "blockquote", "figcaption", "dd", "dt"].includes(tag)) return "text";
		if (tag === "nav") return "navigation";
		if (tag === "header") return "header";
		if (tag === "footer") return "footer";
		if (tag === "form") return "form";
		if (tag === "ul" || tag === "ol" || tag === "dl") return "list";
		if (tag === "figure") return "figure";
		if (tag === "article" || element.hasAttribute("data-ink-card")) return "card";
		if (tag === "section" || tag === "aside") return "section";
		if (tag === "div" && isCardLike(element, rectOf(element))) return "card";
		return "element";
	};

	/** The words of the elements an aria-labelledby names, in its order. */
	const labelledByWords = (element) =>
		(element.getAttribute("aria-labelledby") ?? "")
			.split(/\s+/)
			.map((id) => (id ? document.getElementById(id) : null))
			.filter((one) => one && one !== element)
			.map((one) => one.getAttribute("aria-label") || wordsOf(one, 120, { shown: false }))
			.join(" ");

	/**
	 * A label's words for its field, without what's typed in the field (a label that echoes it as it's typed). A
	 * secret field's value isn't read even for that.
	 */
	const fieldLabelWords = (label, field) => {
		let words = clean(wordsOf(label, 160, { shown: false }), 120);
		const typed = field.tagName === "INPUT" && TYPED.test(field.type) && !isSecretField(field) ? field.value.trim() : "";
		if (typed) {
			const escaped = typed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			words = clean(words.replace(new RegExp(`(^|\\s)${escaped}(?=\\s|$)`, "gi"), " "), 120);
		}
		return words;
	};

	/**
	 * A form field's name, as a screen reader would say it: its aria-labelledby, its <label>, its title, its
	 * placeholder, its name. Never what's typed in it: only a button's value is its caption.
	 */
	const fieldName = (element) => {
		const tag = element.tagName.toLowerCase();
		if (tag === "input" && CAPTIONED.has(element.type)) return clean(element.value || element.name || element.type, 60);
		if (tag === "input" && element.type === "image") return clean(element.alt || element.title || element.name, 60);
		const label = element.labels?.[0];
		return clean(
			labelledByWords(element) ||
				(label ? fieldLabelWords(label, element) : "") ||
				element.getAttribute("title") ||
				element.getAttribute("placeholder") ||
				element.getAttribute("name") ||
				"",
			60
		);
	};

	/**
	 * The first heading of a container that shows, by which the container is named. In a container see-through as
	 * a whole, a heading see-through with it counts.
	 */
	const headingOf = (element) => {
		const faintToo = elementShows(element) === FAINT;
		for (const heading of element.querySelectorAll("h1,h2,h3,h4,h5,h6,caption,legend,figcaption,[data-ink-name]")) {
			const named = heading.getAttribute("data-ink-name");
			if (named) return named;
			const state = elementShows(heading);
			if (state === HIDDEN || (state === FAINT && !faintToo)) continue;
			const words = clean(wordsOf(heading, 160), 60);
			if (words) return words;
		}
		return "";
	};

	const labelOf = (element) => {
		const named = element.getAttribute("data-ink-name");
		if (named) return clean(named, 80);
		const aria = element.getAttribute("aria-label");
		if (aria) return clean(aria, 80);
		const tag = element.tagName.toLowerCase();
		if (tag === "input" || tag === "textarea" || tag === "select") return fieldName(element);
		const labelled = labelledByWords(element);
		if (labelled) return clean(labelled, 80);
		if (tag === "img") return clean(element.alt || element.title || element.src.split("/").pop(), 80);
		if (tag === "svg") return clean(element.querySelector("title")?.textContent ?? "", 60);
		const role = roleOf(element);
		if (["card", "section", "table", "form", "navigation", "list", "header", "footer", "figure"].includes(role)) {
			const heading = headingOf(element);
			if (heading) return clean(heading, 60);
		}
		return clean(wordsOf(element, 160), 80) || clean(element.getAttribute("title") ?? "", 80);
	};

	/**
	 * What state a control is in, in a few words: checked, on, selected, a dropdown's choice, a field empty or filled.
	 * Never what's typed in a field.
	 */
	const stateOf = (element, role) => {
		const tag = element.tagName.toLowerCase();
		const aria = (name) => element.getAttribute(name);
		if (tag === "input" && (element.type === "checkbox" || element.type === "radio")) {
			if (role === "switch") return element.checked ? "on" : "off";
			if (element.indeterminate) return "partly checked";
			return element.checked ? "checked" : "unchecked";
		}
		if (aria("aria-checked") !== null && ["checkbox", "radio option", "switch"].includes(role)) {
			const checked = aria("aria-checked");
			if (role === "switch") return checked === "true" ? "on" : "off";
			return checked === "true" ? "checked" : checked === "mixed" ? "partly checked" : "unchecked";
		}
		if (aria("aria-selected") !== null && role !== "dropdown") return aria("aria-selected") === "true" ? "selected" : "not selected";
		// A toggle button says so only while it's on: a row of filter chips names the one that's chosen.
		if (role === "button" && aria("aria-pressed") === "true") return "pressed";
		if (tag === "select") {
			if (isSecretField(element)) return "";
			const chosen = [...element.selectedOptions].map((option) => clean(option.label || option.text, 40)).filter(Boolean);
			return chosen.length ? clean(chosen.slice(0, 3).join(", "), 80) : "nothing chosen";
		}
		// Only whether there's anything in it: what's in it isn't read out.
		if (tag === "textarea" || (tag === "input" && TYPED.test(element.type))) return element.value.length ? "filled" : "empty";
		return "";
	};

	/** Tags whose edges part words as the page shows them: "Shoes<br>Bags" reads "Shoes Bags", not "ShoesBags". */
	const PARTING = new Set(["BR", "DIV", "P", "LI", "UL", "OL", "DT", "DD", "TD", "TH", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "A", "BUTTON", "LABEL", "OPTION", "SECTION", "ARTICLE", "HEADER", "FOOTER", "NAV", "ASIDE", "FIGCAPTION", "IMG"]);
	/** Tags whose text the page never shows as text: code, styles, markup for later. */
	const UNSEEN = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/;
	/** A field's own text: a dropdown's options, a text box's first value. It isn't words on the page. */
	const FIELD_TEXT = /^(SELECT|TEXTAREA|DATALIST|OPTION|OPTGROUP)$/;

	/**
	 * What checkVisibility answers, except that an element with display: contents (it has no box of its own) is
	 * judged by what it's in.
	 */
	const showsAt = (element, options) => {
		if (element.checkVisibility(options)) return true;
		const style = getComputedStyle(element);
		if (style.display !== "contents") return false;
		// Visibility is inherited, so its own value counts; the rest is for its parent to say.
		if (options?.visibilityProperty && style.visibility !== "visible") return false;
		return element.parentElement ? showsAt(element.parentElement, options) : true;
	};

	/** An SVG's <title>: what the picture says it is, which counts among its words. */
	const isSvgTitle = (node) => node?.namespaceURI === SVGNS && node.localName === "title";

	/** How much of an element shows: not at all, see-through (opacity 0 and staying so), or as it should. */
	const HIDDEN = 0;
	const FAINT = 1;
	const SHOWN = 2;
	/** Whether an element with opacity 0 on it or round it is on its way in: every one of those is animating. */
	const fadingIn = (element) => {
		for (let node = element; node; node = node.parentElement) {
			if (getComputedStyle(node).opacity !== "0") continue;
			if (!node.getAnimations().some((animation) => animation.playState === "running" || animation.pending)) return false;
		}
		return true;
	};
	/**
	 * How an element shows: hidden by display, content-visibility or visibility; faint when it's see-through; else
	 * shown. Opacity 0 that's animating is a fade on its way in, which shows: a card read as it starts to appear
	 * keeps its name.
	 */
	const elementShows = (element) => {
		if (showsAt(element, { visibilityProperty: true, opacityProperty: true })) return SHOWN;
		if (!showsAt(element, { visibilityProperty: true })) return HIDDEN;
		return fadingIn(element) ? SHOWN : FAINT;
	};

	/**
	 * How a text node's words show, by its parent (see elementShows); never a script's or a field's own text, nor
	 * words straight inside a closed <details>. Judged per node, since a child can turn visible again inside
	 * something hidden. `seen` keeps the answers for one read.
	 */
	const textState = (node, seen) => {
		let parent = node.parentElement;
		// A picture's <title> has no box of its own: it shows as its picture does.
		if (isSvgTitle(parent)) parent = parent.parentElement;
		if (!parent || UNSEEN.test(parent.tagName) || FIELD_TEXT.test(parent.tagName)) return HIDDEN;
		// Words straight inside a closed <details> are hidden by it, though the <details> itself shows.
		if (parent.tagName === "DETAILS" && !parent.open) return HIDDEN;
		let shows = seen.get(parent);
		if (shows === undefined) {
			shows = elementShows(parent);
			seen.set(parent, shows);
		}
		return shows;
	};
	/** Whether a text node's words show (see textState). */
	const textShows = (node, seen) => textState(node, seen) === SHOWN;

	/**
	 * An element's words as the page shows them, parted where the page parts them, up to about `max` characters.
	 * Text that doesn't show (a script, a closed menu, a "Today" kept hidden on every other day) isn't counted, nor
	 * see-through words in something that shows; something see-through as a whole (a section waiting to fade in)
	 * is read as it will show. With `shown: false`, hidden words count too (a label kept out of sight still names
	 * its field), but never a script's or a field's own text.
	 */
	const wordsOf = (element, max, { shown = true } = {}) => {
		const seen = new Map();
		const faintToo = shown && elementShows(element) === FAINT;
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
			acceptNode: (node) => {
				if (node.nodeType === Node.TEXT_NODE) {
					const parent = node.parentElement;
					if (!shown) return parent && !UNSEEN.test(parent.tagName) && !FIELD_TEXT.test(parent.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
					const state = textState(node, seen);
					return state === SHOWN || (faintToo && state === FAINT) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
				}
				if (UNSEEN.test(node.tagName) || FIELD_TEXT.test(node.tagName)) return NodeFilter.FILTER_REJECT;
				// A subtree that isn't drawn at all (display:none, a closed <details>) is passed over whole. One kept
				// unseen by visibility isn't, since a child of it can show.
				if (shown && !showsAt(isSvgTitle(node) ? node.parentElement : node)) return NodeFilter.FILTER_REJECT;
				return NodeFilter.FILTER_ACCEPT;
			},
		});
		let text = "";
		for (let node = walker.nextNode(); node && text.length < max; node = walker.nextNode()) {
			if (node.nodeType === Node.TEXT_NODE) text += node.data;
			else if (PARTING.has(node.tagName)) text += " ";
		}
		return text;
	};

	/** The React component a node was rendered by, when the page is a React dev build. */
	const componentOf = (element) => {
		const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
		let fiber = key ? element[key] : null;
		for (let depth = 0; fiber && depth < 40; depth += 1, fiber = fiber.return) {
			const type = fiber.type;
			const name =
				typeof type === "function"
					? type.displayName || type.name
					: type && typeof type === "object"
						? type.displayName || type.render?.displayName || type.render?.name
						: null;
			if (name && name.length > 1 && /^[A-Z]/.test(name)) return name;
		}
		return null;
	};

	/** A value as a CSS string, in double quotes. */
	const cssString = (value) => `"${String(value).replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}"`;

	/**
	 * A selector that names this element and no other, so a mark finds it again after a reload: its id, its
	 * data-testid or data-ink-name, else the path to it from the nearest element named that way (or from body).
	 * However deep the page, the path is kept whole: one cut short could name another element.
	 */
	const selectorOf = (element) => {
		const unique = (selector) => {
			try {
				return document.querySelectorAll(selector).length === 1;
			} catch {
				return false;
			}
		};
		/** An element's own name on the page, when only it has it. */
		const named = (node) => {
			if (node.id && unique(`#${CSS.escape(node.id)}`)) return `#${CSS.escape(node.id)}`;
			for (const name of ["data-testid", "data-ink-name"]) {
				const value = node.getAttribute(name);
				const selector = value ? `[${name}=${cssString(value)}]` : null;
				if (selector && unique(selector)) return selector;
			}
			return null;
		};
		const own = named(element);
		if (own) return own;
		const parts = [];
		for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
			if (node === document.body) {
				parts.unshift("body");
				break;
			}
			const anchor = node === element ? null : named(node);
			if (anchor) {
				parts.unshift(anchor);
				break;
			}
			const tag = node.tagName.toLowerCase();
			const parent = node.parentElement;
			const same = parent ? [...parent.children].filter((child) => child.tagName === node.tagName) : [];
			parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
		}
		return parts.join(" > ");
	};

	/**
	 * An element's id in what Claude reads ("e14"), so Claude can draw on it by name. Kept by the kit, not written on
	 * the element: a page React hydrates would find an attribute it didn't render.
	 */
	const refs = new WeakMap();
	const byRef = new Map();
	const refOf = (element) => {
		let ref = refs.get(element);
		if (!ref) {
			state.refCount += 1;
			ref = `e${state.refCount}`;
			refs.set(element, ref);
			byRef.set(ref, new WeakRef(element));
		}
		return ref;
	};
	/** The element an id was given to, while it's on the page. */
	const elementOfRef = (ref) => {
		const element = byRef.get(String(ref))?.deref();
		return element?.isConnected ? element : null;
	};
	/**
	 * This load of the page. Ids start again at e1 on every load, so a kept target's id is trusted only on the load
	 * that gave it; after a reload its selector finds it.
	 */
	const LOAD = Math.random().toString(36).slice(2, 10);
	/** A target as a mark keeps it: with the load its id was given on. */
	const keptTarget = ({ human: _human, ...target }) => (target.ref ? { ...target, load: LOAD } : target);
	/** The element a kept target names: its live id while this load gave it, else its selector, else null. */
	const elementOfTarget = (target) => {
		if (!target) return null;
		const live = target.ref && (!target.selector || target.load === LOAD) ? elementOfRef(target.ref) : null;
		if (live) return live;
		if (!target.selector) return null;
		try {
			return document.querySelector(target.selector);
		} catch {
			return null;
		}
	};

	/**
	 * Where on its site the page is: its path and query, and its #fragment only when that names a page of the site's
	 * (#/team, #!/team), never a place in this one (#pricing). A site that changes its page without loading it shows
	 * many pages on one load, and a mark belongs to the one it was made on (see isElsewhere). A path, never an
	 * address: a board is one site, and what shows it may be a port or a host name of the hub's, so the hub says the
	 * site's own to Claude. On a page the hub serves from a file, ?v= picks a version of it and is no part of where it
	 * is. None on the hub's own pages: only its scripts run there, and nothing changes the address.
	 */
	const pageNow = () => {
		if (ON_HUB) return null;
		let query = location.search;
		if (state.board && location.pathname.startsWith(`/p/${state.board}/`)) {
			const asked = new URLSearchParams(query);
			asked.delete("v");
			query = String(asked) && `?${asked}`;
		}
		return `${location.pathname}${query}${/^#[!/]/.test(location.hash) ? location.hash : ""}`;
	};
	/** The page a mark made now is made on, as the mark keeps it: nothing where pages aren't told apart. */
	const madeHere = () => {
		const page = pageNow();
		return page === null ? {} : { page };
	};
	/** A page of a site as one page, with or without the slash its path ends in. */
	const pageKeyOf = (page) => page.replace(/\/+(?=[?#]|$)/, "") || "/";
	/**
	 * Whether a mark was made on another page of the site than the one showing. A mark on a recording is the
	 * recording's, wherever it's reviewed. One kept before marks knew their page has none, and shows as it always did.
	 */
	const onOtherPage = (mark) => {
		if (typeof mark.page !== "string" || mark.recording) return false;
		const now = pageNow();
		return now !== null && pageKeyOf(mark.page) !== pageKeyOf(now);
	};
	/** What an element is by what it says: enough to tell that a site kept the element and made another thing of it. */
	const saysOf = (element) => [element.localName, labelOf(element), element.getAttribute("href") ?? "", element.getAttribute("src") ?? "", clean(element.textContent, 400)].join("\n");
	/** The things a mark was just made on, each with what it says now (see isElsewhere). */
	const saidBy = (elements) => elements.filter(Boolean).map((element) => ({ element, says: saysOf(element) }));
	/**
	 * Whether a mark is off the page showing: made on another page of the site, and not on something still here. Only
	 * the very thing it was made on, on this load of the page, counts as still here (a bar the site keeps from page to
	 * page), and only while it shows and says what it did: a selector made on one page can name another page's thing,
	 * and a site may keep an element and change what it is. So a mark of another page whose thing nothing but its
	 * selector could find (after a reload) waits for its own page, where a selector is trusted as it always was.
	 */
	const isElsewhere = (entry) =>
		onOtherPage(entry.mark) &&
		!(entry.madeOn?.length && entry.madeOn.every(({ element, says }) => element.isConnected && showsAt(element, { visibilityProperty: true }) && saysOf(element) === says));
	/**
	 * Says whether a mark is off the page showing, and keeps that on it (`elsewhere`). Going off, what its selector
	 * found for it is let go, and it's put down if it was picked up; coming back, it's looked for at once. Where it's
	 * asked for every frame of a scroll (see follow), what the mark's thing says isn't read again (`read` false): that
	 * it's still on the page is enough until the next look (see sortMarks).
	 */
	const sortByPage = (entry, { read = false } = {}) => {
		const elsewhere = read
			? isElsewhere(entry)
			: onOtherPage(entry.mark) && (Boolean(entry.elsewhere) || !entry.madeOn?.length || entry.madeOn.some(({ element }) => !element.isConnected));
		if (elsewhere === Boolean(entry.elsewhere)) return elsewhere;
		entry.elsewhere = elsewhere;
		if (elsewhere) {
			if (entry.mark.stroke) entry.anchorEl = entry.madeOn?.[0]?.element ?? null;
			if (picked?.id === entry.mark.id) unpick();
			if (reading?.markId === entry.mark.id) hideReading();
		} else entry.retryAt = 0;
		refreshTray();
		return elsewhere;
	};

	/** An element as a mark names it: for the person, "the button "Book a class""; for Claude, with its id. */
	const describe = (element) => {
		const role = roleOf(element);
		const label = labelOf(element);
		const status = stateOf(element, role);
		const component = componentOf(element);
		const ref = refOf(element);
		const human = `${label ? `the ${role} "${label}"` : `the ${role}`}${status ? ` (${status})` : ""}`;
		return {
			ref,
			role,
			label,
			...(status ? { state: status } : {}),
			selector: selectorOf(element),
			component,
			human,
			context: `${human} [${ref}]${component ? ` in <${component}>` : ""}`,
		};
	};

	const listed = (things, key) => {
		const words = things.map((thing) => thing[key]);
		if (words.length === 1) return words[0];
		if (words.length === 2) return `${words[0]} and ${words[1]}`;
		return `${words.length} things: ${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
	};

	const topElementAt = (point) =>
		Number.isFinite(point?.x) && Number.isFinite(point?.y)
			? (document
					.elementsFromPoint(point.x, point.y)
					.find((element) => !isOurs(element) && element !== document.documentElement && element !== document.body) ?? null)
			: null;

	/** What a box on the screen could be pointing at: the elements that cross it, those that read as things. */
	const candidatesIn = (box) => {
		const found = [];
		const all = document.querySelectorAll(`${INTERACTIVE},${BLOCKS},${CONTAINERS},div`);
		for (const element of all) {
			if (isOurs(element) || element.closest("contextpen-layer")) continue;
			const tag = element.tagName.toLowerCase();
			if (tag !== "svg" && element.closest("svg")) continue;
			const rect = rectOf(element);
			if (rect.width < 4 || rect.height < 4) continue;
			if (rect.x > box.x + box.width || rect.x + rect.width < box.x) continue;
			if (rect.y > box.y + box.height || rect.y + rect.height < box.y) continue;
			if (tag === "div" && !element.hasAttribute("data-ink-name") && !isCardLike(element, rect)) continue;
			if (!isVisible(element)) continue;
			found.push({ element, box: rect });
		}
		return found;
	};

	const byReading = (things) => [...things].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);

	/** What parts the words either side of it on one line: a line break, a picture. */
	const BREAKS = /^(BR|IMG)$/;

	/**
	 * The page's text nodes that show (see textState), at most `max`; with `keep`, only those on the screen whose box
	 * it accepts. With `faint`, see-through ones too; `seen` keeps how each one shows. With `spaces`, also what keeps
	 * words apart where only tags are between them: the spaces between the tags, and line breaks and pictures (as
	 * elements).
	 */
	const textNodes = (keep, max = 800, { faint = false, seen = new Map(), spaces = false } = {}) => {
		const range = document.createRange();
		const walker = document.createTreeWalker(document.body, spaces ? NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT : NodeFilter.SHOW_TEXT, {
			acceptNode: (node) => {
				if (node.nodeType === Node.ELEMENT_NODE) return BREAKS.test(node.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
				if (!spaces && !node.data.trim()) return NodeFilter.FILTER_REJECT;
				const shows = textState(node, seen);
				if (shows === HIDDEN || (shows === FAINT && !faint)) return NodeFilter.FILTER_REJECT;
				if (!keep) return NodeFilter.FILTER_ACCEPT;
				range.selectNodeContents(node);
				const rect = range.getBoundingClientRect();
				if (rect.width === 0 || !keep(rect)) return NodeFilter.FILTER_REJECT;
				return NodeFilter.FILTER_ACCEPT;
			},
		});
		const nodes = [];
		let node;
		while (nodes.length < max && (node = walker.nextNode())) nodes.push(node);
		return nodes;
	};

	/** The words near a box that pass `keep`, each with where it is on the screen. */
	const wordsWhere = (box, keep) => {
		const near = (rect) =>
			rect.bottom > box.y - 40 &&
			rect.top < box.y + box.height + 40 &&
			rect.right > box.x - 40 &&
			rect.left < box.x + box.width + 40;
		const picked = [];
		const range = document.createRange();
		for (const node of textNodes(near)) {
			const pattern = /\S+/g;
			let match;
			while ((match = pattern.exec(node.data)) && picked.length < 120) {
				range.setStart(node, match.index);
				range.setEnd(node, match.index + match[0].length);
				const client = range.getBoundingClientRect();
				const rect = { x: client.left, y: client.top, width: client.width, height: client.height };
				if (rect.width > 0 && keep(rect)) picked.push({ text: match[0], rect, node });
			}
		}
		return picked;
	};

	/** Where some words sit, as a mark says it: in the card they're in, or the heading or button they are. */
	const wordsPlace = (words) => {
		const block = meant(words[0]?.node.parentElement);
		if (!block) return null;
		const role = roleOf(block);
		if (["heading", "button", "link", "label", "cell", "list item"].includes(role)) return describe(block);
		const holder = block.closest("article,[data-ink-card],section,li,td,form,header,footer,nav") ?? block;
		return describe(holder);
	};

	/** Words a stroke marked. The reading says `words`: the page names what was marked, whatever shows behind it. */
	const wordsMark = (verb, words) => {
		const quote = clean(words.map((word) => word.text).join(" "), 160);
		const place = wordsPlace(words);
		const holder = place ? elementOfRef(place.ref) : null;
		// The whole of a heading's or a button's words: the heading or the button.
		if (holder && place.label.toLowerCase() === quote.toLowerCase()) return { ...elementsMark(verb, [holder]), words: true };
		return {
			reading: `${verb} "${quote}"${place ? ` in ${place.human}` : ""}`,
			context: `${verb} the words "${quote}"${place ? ` in ${place.context}` : ""}`,
			targets: place ? [{ ...place, quote }] : [{ quote }],
			anchor: holder,
			words: true,
		};
	};

	const elementsMark = (verb, elements) => {
		const named = elements.map((element) => describe(element));
		return {
			reading: `${verb} ${listed(named, "human")}`,
			context: `${verb} ${listed(named, "context")}`,
			targets: named,
			anchor: elements[0],
		};
	};

	/** The picture something on the page is part of: an image, a video, or an SVG drawing (the outermost, for its parts). */
	const pictureOf = (element) => {
		if (!(element instanceof Element)) return null;
		const media = element.closest("img,video");
		if (media) return media;
		let drawing = element.closest("svg");
		for (let up = drawing?.parentElement?.closest("svg"); up; up = up.parentElement?.closest("svg")) drawing = up;
		return drawing ?? null;
	};
	/** The least a picture measures for part of it to mean something: smaller is an icon, part of what it's on. */
	const PICTURE_LEAST = { width: 64, height: 48 };

	/**
	 * A loop or a box over part of a picture (an image, a video, an SVG drawing): which part of it, as a canvas's part
	 * is said, kept as a region of it so a mark drawn on this one goes round that part. A picture of it with the stroke
	 * on it is kept for Claude to look at, where the page lets it be read back. `stroke` is the person's own, in screen
	 * points.
	 */
	const pictureMark = (verb, polygon, picture, stroke) => {
		const rect = rectOf(picture);
		const box = strokeBox(polygon);
		const unit = (value) => Math.min(Math.max(value, 0), 1);
		const from = { x: unit((box.x - rect.x) / rect.width), y: unit((box.y - rect.y) / rect.height) };
		const region = {
			...from,
			width: unit((box.x + box.width - rect.x) / rect.width) - from.x,
			height: unit((box.y + box.height - rect.y) / rect.height) - from.y,
		};
		const part = describe(picture);
		const where = (name) => regionWords(region).replace(/the frame$/, name);
		const spot = `x ${percentOf(region.x)}–${percentOf(region.x + region.width)}, y ${percentOf(region.y)}–${percentOf(region.y + region.height)} of it`;
		const drawn = stroke ?? { tool: "loop", points: polygon };
		const local = drawn.points.map((point) => ({ x: point.x - rect.x, y: point.y - rect.y }));
		return {
			reading: `${verb} ${where(part.human)}`,
			context: `${verb} ${where(part.context)} (${spot})`,
			targets: [{ ...part, region }],
			anchor: picture,
			afterMark: (mark) => snapPicture(picture, mark, { tool: drawn.tool, local }, { width: rect.width, height: rect.height }),
		};
	};

	/**
	 * What a shape round some screen area covers: whole things inside it, else the words, else what's under it (which
	 * part, on a picture). `stroke` is the person's own, for a picture of what it marked.
	 */
	const readEnclosure = (verb, polygon, stroke = null) => {
		const box = strokeBox(polygon);
		const candidates = candidatesIn(box);
		const enclosed = candidates.filter((candidate) => encloses(polygon, candidate.box));
		const outer = enclosed.filter(
			(candidate) => !enclosed.some((other) => other !== candidate && other.element.contains(candidate.element))
		);
		const words = wordsWhere(box, (rect) => insidePolygon(centerOf(rect), polygon));
		const loose = words.filter((word) => !outer.some((candidate) => holds(candidate.box, centerOf(word.rect))));
		if (outer.length && loose.length <= 2) {
			const things = byReading(outer).slice(0, 6).map((one) => one.element);
			// Things drawn round whole are what was marked, as words are; a canvas drawn round whole is read by what's
			// in it instead (see readFor).
			return { ...elementsMark(verb, things), words: things.some((thing) => !(thing instanceof HTMLCanvasElement)) };
		}
		if (words.length) return wordsMark(verb, words);
		const top = topElementAt(centerOf(box));
		const picture = pictureOf(top);
		if (picture) {
			const size = rectOf(picture);
			if (size.width >= PICTURE_LEAST.width && size.height >= PICTURE_LEAST.height) return pictureMark(verb, polygon, picture, stroke);
		}
		const under = meant(top);
		if (under) {
			const part = describe(under);
			// Only part of it: drawing on this mark again goes round the person's ink, not the whole thing.
			return { reading: `${verb} part of ${part.human}`, context: `${verb} part of ${part.context}`, targets: [{ ...part, part: true }], anchor: under };
		}
		return { reading: `${verb} an empty spot`, context: `${verb} an empty spot on the page`, targets: [], anchor: null };
	};

	const readPoint = (verb, point) => {
		const element = meant(topElementAt(point));
		if (!element) return { reading: `${verb} an empty spot`, context: `${verb} an empty spot on the page`, targets: [], anchor: null };
		return elementsMark(verb, [element]);
	};

	/** Whether an element reads as a thing of its own: a control, something named, words, a picture. */
	const isThing = (element) => element instanceof Element && element.matches(`${INTERACTIVE},${BLOCKS}`);

	/** How far on along an arrow, and how far round its head, what it stopped short of is looked for. */
	const AIM_AHEAD = [6, 12, 18, 24];
	const AIM_ROUND = [12, 20];
	/**
	 * How far back from an arrow's tail what it's from is looked for: a tail starts on what it's from, or just off its
	 * edge. One a little way from a thing, in the space beside it, isn't from that thing.
	 */
	const AIM_BACK = [6, 12];

	/** Whether a point on the screen is on an element's own words, not the space round them. */
	const onWords = (element, point) => {
		if (!element) return false;
		const range = document.createRange();
		for (const node of element.childNodes) {
			if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue;
			range.selectNodeContents(node);
			for (const box of range.getClientRects()) if (point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom) return true;
		}
		return false;
	};

	/**
	 * What the end of an arrow (or of a pen line) points at, on the screen. On a thing (a button, a heading, a picture)
	 * it's that thing, and on words it's what they're in. Where it names only what holds things (a card's padding, the
	 * gap a hero's button sits in), the arrow stopped just short of what it meant, as arrows are drawn: the first thing
	 * a little further on `along` it (a unit), as far as `reach`, else the nearest a little way round, as far as
	 * `round`, a control before words. Only something inside what the end is on, never across into the next card.
	 */
	const aimedAt = (point, along = null, { reach = AIM_AHEAD, round = AIM_ROUND } = {}) => {
		const under = topElementAt(point);
		const exact = meant(under);
		// Words of a card's own (a time, a price in a plain box): the end is on them, not short of something else.
		if (isThing(exact) || onWords(under, point)) return exact;
		const fits = (found) => isThing(found) && found !== exact && (!exact || exact.contains(found));
		const at = (dx, dy) => meant(topElementAt({ x: point.x + dx, y: point.y + dy }));
		if (along) {
			for (const ahead of reach) {
				const found = at(along.x * ahead, along.y * ahead);
				if (fits(found)) return found;
			}
		}
		for (const radius of round) {
			let best = null;
			let bestScore = Infinity;
			for (let step = 0; step < 8; step += 1) {
				const way = { x: Math.cos((step * Math.PI) / 4), y: Math.sin((step * Math.PI) / 4) };
				const found = at(way.x * radius, way.y * radius);
				if (!fits(found)) continue;
				// A control before words; between those, the side the arrow was going.
				const score = (found.matches(INTERACTIVE) ? 0 : 2) - (along ? way.x * along.x + way.y * along.y : 0);
				if (score < bestScore) {
					bestScore = score;
					best = found;
				}
			}
			if (best) return best;
		}
		return exact;
	};

	/** Which way a stroke runs where it ends, as a unit: from a little way back along it. Null for a dot. */
	const endDirection = (points) => {
		const end = points.at(-1);
		let from = points[0];
		for (let index = points.length - 2; index >= 0; index -= 1) {
			from = points[index];
			if (Math.hypot(end.x - from.x, end.y - from.y) >= 24) break;
		}
		const length = Math.hypot(end.x - from.x, end.y - from.y);
		return length ? { x: (end.x - from.x) / length, y: (end.y - from.y) / length } : null;
	};

	/** What a stroke ending at a point along a way points at (see aimedAt), as a mark reads it. */
	const readAim = (point, along) => {
		const element = aimedAt(point, along);
		return element ? elementsMark("pointed at", [element]) : readPoint("pointed at", point);
	};

	/**
	 * A finished stroke of the person's, read into words by the page's own layout. It says `words` when the page
	 * names what was marked (words, or things drawn round whole), which a canvas behind them doesn't read instead.
	 */
	const readStroke = (tool, points) => {
		const client = points.map((point) => ({ x: point.x - scrollX, y: point.y - scrollY }));
		if (tool === "box") {
			const box = strokeBox([client[0], client.at(-1)]);
			return readEnclosure("boxed", boxPolygon(box), { tool: "box", points: [client[0], client.at(-1)] });
		}
		if (tool === "arrow") {
			// Each end by what it aims at: the head on along the arrow, the tail just back along it. A head stopped just
			// short of a button points at the button, not at the card it's in; a tail drawn in the space beside a heading
			// isn't from the heading.
			const along = endDirection(client);
			const to = aimedAt(client.at(-1), along);
			const from = aimedAt(client[0], along && { x: -along.x, y: -along.y }, { reach: AIM_BACK, round: [] });
			// Drawn in from the space round what it points at (from the hero's margin to its button): it points at it.
			const fromAround = Boolean(from && to) && !isThing(from) && from.contains(to);
			if (from && to && from !== to && !fromAround) {
				const a = describe(from);
				const b = describe(to);
				// Two ends that read the same ("from the card "Plans" to the card "Plans"") point at one thing.
				if (a.human !== b.human) {
					return {
						reading: `drew an arrow from ${a.human} to ${b.human}`,
						context: `drew an arrow from ${a.context} to ${b.context}`,
						targets: [a, b],
						anchor: from,
					};
				}
			}
			return to ? elementsMark("pointed at", [to]) : readPoint("pointed at", client.at(-1));
		}
		if (tool === "note") return readPoint("noted on", client[0]);
		const shape = classifyStroke(client);
		const verb = markVerb(shape, client);
		if (shape === "loop") return readEnclosure(verb, client, { tool: "pen", points: client });
		if (shape === "line" && isFlat(client)) {
			const lineY = (client[0].y + client.at(-1).y) / 2;
			const box = strokeBox(client);
			const above = wordsWhere({ x: box.x, y: lineY - 40, width: box.width, height: 50 }, (rect) => {
				const middle = centerOf(rect);
				const bottom = rect.y + rect.height;
				return bottom > lineY - 36 && bottom < lineY + 16 && middle.x >= box.x - 6 && middle.x <= box.x + box.width + 6;
			});
			if (above.length) {
				// The one line of words the stroke runs under: the nearest bottom edge, and words that share it.
				const bottomOf = (word) => word.rect.y + word.rect.height;
				const nearest = above.reduce((best, word) => (Math.abs(lineY - bottomOf(word)) < Math.abs(lineY - bottomOf(best)) ? word : best));
				const line = above.filter((word) => Math.abs(bottomOf(word) - bottomOf(nearest)) < Math.max(6, nearest.rect.height * 0.5));
				return wordsMark(verb, line);
			}
			return readPoint(verb, { x: box.x + box.width / 2, y: lineY - 12 });
		}
		// A line drawn as an arrow is: its end may stop short of what it points at. A dot is where it is.
		if (shape === "line") return readAim(client.at(-1), endDirection(client));
		if (shape === "tap") return readPoint("pointed at", client.at(-1));
		const box = strokeBox(client);
		const words = wordsWhere(box, (rect) => holds(box, centerOf(rect)));
		if (words.length) return wordsMark(verb, words);
		return readEnclosure(verb, boxPolygon(box), { tool: "pen", points: client });
	};

	// --- Rendering marks -------------------------------------------------------------------------------------------

	/** What a mark says, after what it reads, while what it's on isn't showing (see anchorShift). */
	const AWAY = " · on something not showing now";
	/** What a mark says after that while the hub hasn't kept it, and why (see sendMark). */
	const NOT_KEPT = " · not kept: ";
	/** A mark's title as it stands now: what it reads, then whether it's on something away, and whether it's kept. */
	const awayTitle = (entry, title) =>
		`${String(title ?? "").split(NOT_KEPT)[0].replace(AWAY, "")}${entry?.anchorHidden ? AWAY : ""}${entry?.refused ? `${NOT_KEPT}${entry.refused}` : ""}`;

	const badgeEl = (mark) => {
		const badge = document.createElement("button");
		badge.className = `badge ${mark.author}${mark.status === "sent" ? " sent" : ""}`;
		badge.textContent = String(mark.n);
		badge.title = `${mark.author === "claude" ? "Claude " : ""}${mark.reading}${mark.note ? ` — "${mark.note}"` : ""}`;
		badge.addEventListener("click", (event) => {
			event.stopPropagation();
			const entry = state.marks.get(mark.id);
			if (entry) showReading(entry, { menu: true });
		});
		badge.addEventListener("mouseenter", () => {
			const entry = state.marks.get(mark.id);
			// While its note is being written, the note box says what the mark reads as.
			if (entry && editor?.markId !== mark.id) showReading(entry);
		});
		badge.addEventListener("mouseleave", () => hideReading({ soon: true }));
		layer.append(badge);
		return badge;
	};

	/** A mark Claude resolved: its ink fades, its badge turns green, and Claude's answer sits beside the badge. */
	const syncResolved = (entry) => {
		if (!entry) return;
		const resolved = entry.mark.status === "resolved";
		if (entry.group) entry.group.style.opacity = resolved ? "0.35" : "";
		if (entry.note) entry.note.style.opacity = resolved ? "0.5" : "";
		const badge = entry.badge;
		if (!badge) return;
		badge.classList.toggle("resolved", resolved);
		let chip = badge.querySelector(".answer");
		if (!resolved) return void chip?.remove();
		if (!chip) {
			chip = document.createElement("span");
			chip.className = "answer";
			badge.append(chip);
		}
		chip.textContent = entry.mark.answer ? `✓ ${entry.mark.answer}` : "✓ Resolved";
		fitAnswer(entry);
		badge.title = awayTitle(entry, `${entry.mark.reading} — resolved${entry.mark.answer ? `: ${entry.mark.answer}` : ""}`);
	};

	/** Claude's label: a small card by its ink, typed out as the pencil writes it. */
	const noteEl = (author) => {
		const note = document.createElement("div");
		note.className = `note ${author}`;
		if (author === "claude") note.innerHTML = `<span class="spark">${ICONS.spark}</span><span class="said"></span>`;
		else note.innerHTML = `<span class="said"></span>`;
		layer.append(note);
		return note;
	};

	/** The person's words on the page: ink text where they typed it, which a click opens again to change. */
	const inkTextEl = (entry) => {
		const text = document.createElement("div");
		text.className = "ink-text person";
		text.innerHTML = `<span class="said"></span>`;
		text.addEventListener("pointerdown", (event) => {
			if (activeTool() !== "pointer") return;
			event.stopPropagation();
			event.preventDefault();
			editNote(entry.mark.id);
		});
		layer.append(text);
		return text;
	};

	/** The element a freehand mark was drawn on, found by its selector and kept while it's on the page. */
	const anchorOf = (entry) => {
		const selector = entry.mark.stroke?.anchor?.selector;
		if (!selector) return null;
		// Made on another page of the site than the one showing: only the thing it was drawn on, while that's still here
		// (see isElsewhere). Its selector isn't asked: on this page it could name something else.
		if (onOtherPage(entry.mark)) {
			const made = entry.madeOn?.[0]?.element;
			return !entry.elsewhere && made?.isConnected ? made : null;
		}
		if (entry.anchorEl?.isConnected) return entry.anchorEl;
		try {
			entry.anchorEl = document.querySelector(selector);
		} catch {
			entry.anchorEl = null;
		}
		return entry.anchorEl;
	};

	/**
	 * Anchors that weren't showing when their marks were placed. A menu opened by hovering it, or closed again, moves
	 * nothing else on the page, but its size goes from nothing or to it: then the marks are placed again, so a mark
	 * on it shows in full while it's open and faint once it's closed.
	 */
	const awayWatch = new ResizeObserver(() => relayout());

	/** A freehand mark's ink as it was drawn, in page points: its line, or the words of one typed on the page. */
	const drawnBoxOf = (entry) => {
		if (entry.hits?.length) return strokeBox(entry.hits);
		const text = entry.mark.stroke?.text;
		return text && entry.note ? { x: text.x, y: text.y, width: entry.note.offsetWidth, height: entry.note.offsetHeight } : null;
	};

	/**
	 * Where ink drawn on an anchor starts, along one way, once the anchor has changed size there (a narrower window
	 * wraps a paragraph): `ink` and the anchor `then` as drawn and the anchor `now`, each a start and a size. Across
	 * (`share`), the ink's middle keeps its share of the anchor's width while it's over the anchor, and its distance
	 * from the anchor's edge while it's beside it; down, its distance from the anchor's top. Ink that was inside the
	 * anchor stays inside it, as far as it fits.
	 */
	const refit = (ink, then, now, share) => {
		const middle = ink.start + ink.size / 2 - then.start;
		const part = share && then.size > 0 ? between(middle / then.size, 0, 1) : 0;
		const start = now.start + part * now.size + middle - part * then.size - ink.size / 2;
		if (ink.start < then.start - 1 || ink.start + ink.size > then.start + then.size + 1) return start;
		return ink.size <= now.size ? between(start, now.start, now.start + now.size - ink.size) : now.start + (now.size - ink.size) / 2;
	};

	/**
	 * Where a freehand mark's anchor is now, against where it was when drawn: how far the mark has to move. While the
	 * anchor keeps its size the ink moves exactly as it does; once it's another size, the ink is fitted to it again
	 * (see refit), so ink far along a wide anchor doesn't fly off when the window narrows. While the anchor isn't
	 * showing (a menu closed again, a tab not chosen, gone from the page) the mark stays where it last was, and
	 * `anchorHidden` says so: an anchor that isn't drawn measures as the screen's corner.
	 */
	const anchorShift = (entry) => {
		const element = anchorOf(entry);
		const kept = entry.shift ?? { x: 0, y: 0 };
		entry.anchorHidden = Boolean(entry.mark.stroke?.anchor?.selector) && (!element || !showsAt(element, { visibilityProperty: true }));
		if (entry.anchorHidden && element) awayWatch.observe(element);
		if (!element || entry.anchorHidden) return kept;
		const { anchor } = entry.mark.stroke;
		const now = toDoc(rectOf(element));
		const moved = { x: now.x - anchor.x, y: now.y - anchor.y };
		// Marks drawn before anchors kept their size move with the anchor's corner alone.
		const resized = (size, was) => Number.isFinite(was) && Math.abs(size - was) >= 0.5;
		const ink = resized(now.width, anchor.width) || resized(now.height, anchor.height) ? drawnBoxOf(entry) : null;
		if (!ink) return moved;
		const span = (box, way) => (way === "x" ? { start: box.x, size: box.width } : { start: box.y, size: box.height });
		const fitted = (way) => refit(span(ink, way), span(anchor, way), span(now, way), way === "x") - span(ink, way).start;
		return { x: resized(now.width, anchor.width) ? fitted("x") : moved.x, y: resized(now.height, anchor.height) ? fitted("y") : moved.y };
	};

	/** A freehand mark's move, kept so its ink stays on the page: one on an empty spot, or beside its anchor, too. */
	const onPage = (entry, shift) => {
		const ink = drawnBoxOf(entry);
		if (!ink) return shift;
		const page = pageBox();
		const back = (start, size, room) => (size > room ? 0 : start < 0 ? -start : Math.min(0, room - start - size));
		const x = back(ink.x + shift.x, ink.width, page.width);
		const y = back(ink.y + shift.y, ink.height, page.height);
		return x || y ? { x: shift.x + x, y: shift.y + y } : shift;
	};

	/** The surface a mark is on (a video's frame, a model's stage): the nearest round what it marks. */
	const surfaceOf = (entry) => {
		if (!state.surfaces.length) return null;
		const element = targetOf(entry);
		let found = null;
		for (const { element: surface } of state.surfaces) {
			const on = surface === entry.live?.surface || (element instanceof Node && surface.contains(element));
			if (on && (!found || found.contains(surface))) found = surface;
		}
		return found;
	};
	/** A surface's box on the page; none for one that isn't showing. */
	const surfaceBox = (surface) => {
		if (!surface?.isConnected) return null;
		const box = docBoxOf(surface);
		return box.width > 0 && box.height > 0 ? box : null;
	};
	/** Whether what a mark is on scrolls in a box of its own (a panel, a carousel): that box keeps the mark (see clipInk). */
	const scrollsInBox = (entry) => {
		const target = targetOf(entry);
		if (!(target instanceof Element) || !target.isConnected) return false;
		if (entry.boxedFor !== target) {
			entry.boxedFor = target;
			entry.boxed = clippersOf(target).some((clipper) => clipper.scrolls);
		}
		return entry.boxed;
	};
	/**
	 * No room to keep to: a mark on what scrolls in a box of its own goes where its target goes, out of the page's sight
	 * too, and the box shows only what of it is in the box.
	 */
	const OPEN_ROOM = { x: 0, y: 0, width: Infinity, height: Infinity, open: true };
	/**
	 * What a mark's number and note keep inside, in page points: the surface it's on (the stage, never the panel beside
	 * it); else, but for a mark on what scrolls in a box of its own, the page's own size.
	 */
	const roomOf = (entry) => surfaceBox(surfaceOf(entry)) ?? (scrollsInBox(entry) ? OPEN_ROOM : pageBox());
	/** The room at a point on the page: the nearest surface there, else the page. */
	const roomAt = (point) => {
		let found = null;
		for (const { element } of state.surfaces) {
			const box = surfaceBox(element);
			if (box && holds(box, point) && (!found || found.contains(element))) found = element;
		}
		return surfaceBox(found) ?? pageBox();
	};
	/**
	 * Where a note's box goes to be inside its room: moved left and up as little as it takes, its start kept in, and
	 * as far from the right edge as a note keeps (words on the page as they wrap, see fitNote; a label 8).
	 */
	const keptIn = (room, at, note) => ({
		x: between(at.x, room.x, room.x + room.width - (note.classList.contains("ink-text") ? 12 : 8) - note.offsetWidth),
		y: between(at.y, room.y, room.y + room.height - note.offsetHeight),
	});
	/** How far a note by ink may be moved back into its room as it is; further, and it goes where a label would. */
	const NOTE_SLACK = 24;
	/** A resolved number's answer reads on the side of it its room has space on: right of it, else left of it. */
	const fitAnswer = (entry, room = roomOf(entry)) => {
		const chip = entry.badge?.querySelector(".answer");
		if (!chip) return;
		// The number's middle, and the answer's reach from it either way (see .badge .answer in STYLE).
		const middle = parseFloat(entry.badge.style.left);
		const reach = 15 + chip.offsetWidth;
		chip.classList.toggle("before", middle + reach > room.x + room.width - 8 && middle - reach >= room.x + 8);
	};

	const placeFreehand = (entry) => {
		// Made on another page of the site than the one showing (see isElsewhere): off this one, till its own is back.
		if (sortByPage(entry)) return void applyVisibility(entry);
		const { mark, group, badge, note } = entry;
		const room = roomOf(entry);
		let shift = room.open ? anchorShift(entry) : onPage(entry, anchorShift(entry));
		const textAt = () => ({ x: mark.stroke.text.x + shift.x, y: mark.stroke.text.y + shift.y });
		// Words typed on the page are the mark itself: past their room (a narrower window, the panel beside a stage),
		// they're moved back in, and their number with them.
		if (note && mark.stroke.text && mark.kind === "text" && !room.open) {
			const spot = textAt();
			placeNote(note, spot, room);
			const kept = keptIn(room, spot, note);
			shift = { x: shift.x + kept.x - spot.x, y: shift.y + kept.y - spot.y };
		}
		entry.shift = shift;
		group.setAttribute("transform", `translate(${shift.x} ${shift.y})`);
		const at = { x: mark.stroke.badge.x + shift.x, y: mark.stroke.badge.y + shift.y };
		badge.style.left = `${between(at.x, room.x + 12, room.x + room.width - 12)}px`;
		badge.style.top = `${between(at.y, room.y + 12, room.y + room.height - 12)}px`;
		fitAnswer(entry, room);
		// Ink not drawn now (out of sight in its box) has no box: a label goes by the number.
		const drawn = () => (group.childNodes.length && group.style.display !== "none" && group.getBBox().width ? docBoxOf(group) : { x: at.x, y: at.y, width: 1, height: 1 });
		if (note && mark.stroke.text) {
			const spot = textAt();
			placeNote(note, spot, room);
			// A note by ink past its room is moved back in when it's a little past it (a scrollbar's width), and goes by
			// the ink, where a label would, when it's far past it.
			const kept = room.open ? spot : keptIn(room, spot, note);
			const far = Math.hypot(kept.x - spot.x, kept.y - spot.y) > NOTE_SLACK;
			if (kept.x !== spot.x || kept.y !== spot.y) placeNote(note, far ? labelSpot(note, drawn(), entry) : kept, room);
		} else if (note && (!entry.anchorHidden || !note.style.left)) {
			// A label by the ink finds its spot again; while what the mark is on isn't showing, it waits where it was.
			placeNote(note, labelSpot(note, drawn(), entry), room);
		}
		clipInk(entry);
		applyVisibility(entry);
	};

	const placeNote = (note, at, room = pageBox()) => {
		note.style.left = `${at.x}px`;
		note.style.top = `${at.y}px`;
		if (note.classList.contains("ink-text")) fitNote(note, at.x, room);
	};

	/** The widest a note written by a mark runs before it wraps; near the page's edge, the room that's left. */
	const NOTE_WIDTH = 220;
	const NOTE_LEAST = 140;
	/** The right edge of the room a note has: the window's, or its room's (see roomOf) where that's nearer. */
	const roomRight = (room) => Math.min(scrollX + innerWidth, room.x + room.width);
	/** Wraps a note to the room right of where it starts, in the window and its room; answers how much room there is. */
	const fitNote = (note, x, room = pageBox()) => {
		const space = roomRight(room) - 12 - x;
		note.style.maxWidth = `${Math.max(NOTE_LEAST, Math.min(NOTE_WIDTH, space))}px`;
		return space;
	};

	/** A plain stroked line: marks saved before ink had weight, and the eraser's trail. */
	const strokeStyle = (path, author, stroke) => {
		path.setAttribute("fill", "none");
		path.setAttribute("stroke", COLORS[author] ?? author);
		path.setAttribute("stroke-width", String(stroke.width ?? 3));
		path.setAttribute("stroke-linecap", "round");
		path.setAttribute("stroke-linejoin", "round");
		path.setAttribute("opacity", String(stroke.opacity ?? 0.92));
	};

	const addInk = (group, d, author, stroke) => {
		const halo = svg("path", { d });
		strokeStyle(halo, "rgba(255,255,255,0.82)", { width: (stroke.width ?? 3) + 4, opacity: 1 });
		const main = svg("path", { d });
		strokeStyle(main, author, stroke);
		group.append(halo, main);
		return [halo, main];
	};

	/** A piece's line every few pixels: what the pen actually travels, raw for the person's own hand. */
	const centerlineOf = (piece) => (piece.raw ? piece.points : piece.curve ? spline(piece.points) : densify(piece.points));

	/** A filled outline of ink, with a thin pale rim so it reads on a coloured button as well as on white. */
	const inkPathEl = (author, look) => {
		const path = svg("path");
		path.setAttribute("fill", COLORS[author] ?? author);
		path.setAttribute("opacity", String(look.opacity ?? 1));
		if (look.pen !== "highlighter") {
			path.setAttribute("stroke", "rgba(255,255,255,0.86)");
			path.setAttribute("stroke-width", "2.6");
			path.setAttribute("stroke-linejoin", "round");
			path.setAttribute("paint-order", "stroke");
		}
		return path;
	};

	const outlineOf = (line, look, { last = true, pressure = false } = {}) =>
		outlinePath(
			freehand(line, { ...PENS[look.pen ?? "marker"], ...(look.size ? { size: look.size } : {}), last, simulatePressure: !pressure })
		);

	/** Ink for a mark's pieces, at once; the points it covers, for the eraser. */
	const drawPieces = (group, pieces, author, look) => {
		const hits = [];
		for (const piece of pieces) {
			const line = centerlineOf(piece);
			if (line.length === 0) continue;
			const path = inkPathEl(author, look);
			path.setAttribute("d", outlineOf(line, look, { pressure: piece.pressure }));
			group.append(path);
			hits.push(...line);
		}
		return hits;
	};

	// --- Boxes and arrows as shapes: kept as their geometry, so they can be picked up, moved and resized ------------

	/** A box between two corners, made square when Shift is held. */
	const boxFrom = (a, b, square = false) => {
		let width = b.x - a.x;
		let height = b.y - a.y;
		if (square) {
			const side = Math.max(Math.abs(width), Math.abs(height));
			width = Math.sign(width || 1) * side;
			height = Math.sign(height || 1) * side;
		}
		return { x: Math.min(a.x, a.x + width), y: Math.min(a.y, a.y + height), width: Math.abs(width), height: Math.abs(height) };
	};

	/** A box or an arrow as a shape: what it is and where, in page coordinates as drawn. */
	const shapeOf = (tool, points, seed, square = false) =>
		tool === "box"
			? { type: "box", ...boxFrom(points[0], points.at(-1), square) }
			: { type: "arrow", from: { x: points[0].x, y: points[0].y }, to: { x: points.at(-1).x, y: points.at(-1).y }, seed };

	const roundShape = (shape) =>
		shape.type === "box"
			? { type: "box", x: round1(shape.x), y: round1(shape.y), width: round1(shape.width), height: round1(shape.height) }
			: { type: "arrow", from: { x: round1(shape.from.x), y: round1(shape.from.y) }, to: { x: round1(shape.to.x), y: round1(shape.to.y) }, seed: shape.seed };

	/** A shape moved by a distance. */
	const movedShape = (shape, by) =>
		shape.type === "box"
			? { ...shape, x: shape.x + by.x, y: shape.y + by.y }
			: { ...shape, from: { x: shape.from.x + by.x, y: shape.from.y + by.y }, to: { x: shape.to.x + by.x, y: shape.to.y + by.y } };

	/** The two points a shape is read from: a box's corners, an arrow's ends. */
	const shapePoints = (shape) =>
		shape.type === "box"
			? [
					{ x: shape.x, y: shape.y },
					{ x: shape.x + shape.width, y: shape.y + shape.height },
				]
			: [shape.from, shape.to];

	const roundedRect = ({ x, y, width, height }, corner = 5) => {
		const r = Math.min(corner, width / 2, height / 2);
		return `M ${x + r} ${y} H ${x + width - r} Q ${x + width} ${y} ${x + width} ${y + r} V ${y + height - r} Q ${x + width} ${y + height} ${x + width - r} ${y + height} H ${x + r} Q ${x} ${y + height} ${x} ${y + height - r} V ${y + r} Q ${x} ${y} ${x + r} ${y} Z`;
	};

	/**
	 * Draws a shape into its group. A box is a clean rectangle; an arrow keeps its hand-drawn line. A mark of the
	 * person's also gets a wide clear edge, to pick it up by with the pointer. Answers the points it covers.
	 */
	const drawShape = (group, shape, author, id = null) => {
		group.replaceChildren();
		let hits;
		if (shape.type === "box") {
			const d = roundedRect(shape);
			group.append(
				svg("path", { d, fill: "none", stroke: "rgba(255,255,255,0.85)", "stroke-width": 5.6, "stroke-linejoin": "round" }),
				svg("path", { d, fill: "none", stroke: COLORS[author] ?? author, "stroke-width": 2.6, "stroke-linejoin": "round" })
			);
			const { x, y, width, height } = shape;
			hits = densify(
				[
					{ x, y },
					{ x: x + width, y },
					{ x: x + width, y: y + height },
					{ x, y: y + height },
					{ x, y },
				],
				6
			);
		} else {
			hits = drawPieces(group, arrowAlong(shape.from, shape.to, shape.seed ?? 7).pieces, author, { pen: "marker" });
		}
		if (id) {
			const grip = svg("path", {
				d: shape.type === "box" ? roundedRect(shape) : `M ${shape.from.x} ${shape.from.y} L ${shape.to.x} ${shape.to.y}`,
				fill: "none",
				stroke: "transparent",
				"stroke-width": 18,
				class: "grip",
			});
			grip.style.pointerEvents = "stroke";
			grip.style.cursor = "move";
			grip.addEventListener("pointerdown", (event) => startShapeDrag(event, id, "move"));
			group.append(grip);
		}
		return hits;
	};

	/** Whether an element stays put on the screen as the page scrolls (in a fixed or sticky container). */
	const isPinned = (element) => {
		for (let node = element; node instanceof Element && node !== document.documentElement; node = node.parentElement) {
			const position = getComputedStyle(node).position;
			if (position === "fixed" || position === "sticky") return true;
		}
		return false;
	};

	/** Draws a freehand mark. `anchorEl` is the element it was just drawn on, kept so it isn't looked for again. */
	const renderFreehand = (mark, { anchorEl = null } = {}) => {
		const group = svg("g", { "data-mark": mark.id });
		if (mark.time?.at !== undefined) group.setAttribute("data-at", String(mark.time.at));
		const entry = { mark, group, badge: null, note: null, pinned: false, hits: [], shift: { x: 0, y: 0 }, anchorEl, madeOn: saidBy([anchorEl]) };
		entry.elsewhere = isElsewhere(entry);
		if (mark.stroke.shape) entry.hits = drawShape(group, mark.stroke.shape, mark.author, mark.author === "person" ? mark.id : null);
		else if (mark.stroke.pieces) entry.hits = drawPieces(group, mark.stroke.pieces, mark.author, { pen: "marker" });
		else if (mark.stroke.d) addInk(group, mark.stroke.d, mark.author, { width: 3, opacity: 0.92 });
		ink.append(group);
		entry.badge = badgeEl(mark);
		entry.pinned = isPinned(anchorOf(entry));
		if (mark.note) {
			entry.note = inkTextEl(entry);
			entry.note.querySelector(".said").textContent = mark.note;
		}
		state.marks.set(mark.id, entry);
		placeFreehand(entry);
		applyVisibility(entry);
		return entry;
	};

	const docBoxOf = (element) => toDoc(rectOf(element));
	const overlapArea = (a, b) =>
		Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
		Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

	/** What's already drawn on the page: other marks' ink and labels, which a new label shouldn't cover. */
	const occupied = (except) => {
		const boxes = [];
		for (const entry of state.marks.values()) {
			if (entry === except) continue;
			if (entry.note && entry.note.style.visibility !== "hidden") boxes.push(docBoxOf(entry.note));
			if (entry.group && entry.group.style.display !== "none" && entry.group.childNodes.length) boxes.push(docBoxOf(entry.group));
		}
		return boxes;
	};

	/**
	 * How many of eight points across a spot on the page land on the page's words or controls: a label goes in the
	 * margin where it can. A control counts `controls` times: a note on a link would take its clicks.
	 */
	const wordsUnder = (rect, controls = 1) => {
		let hits = 0;
		for (let column = 0; column < 4; column += 1) {
			for (let row = 0; row < 2; row += 1) {
				const x = rect.x - scrollX + (rect.width * (column + 0.5)) / 4;
				const y = rect.y - scrollY + (rect.height * (row + 0.5)) / 2;
				if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
				const element = topElementAt({ x, y });
				if (element?.closest(INTERACTIVE)) hits += controls;
				else if (element && [...element.childNodes].some((node) => node.nodeType === 3 && node.data.trim())) hits += 1;
			}
		}
		return hits;
	};

	/**
	 * Where a label goes by what it's about: right of it, below, above, or left — the first spot on the page
	 * that covers neither the thing itself nor other marks and their labels, preferring one in view.
	 */
	const labelSpot = (note, box, entry) => {
		const width = note.offsetWidth || 220;
		const height = note.offsetHeight || 40;
		// In the page as it is without the kit's own, or in the surface the mark is on; and off the page's bars. One on what
		// scrolls in a box keeps to the page's width, its box hiding what of it is out of the box.
		const own = roomOf(entry);
		const room = own.open ? { ...pageBox(), height: Infinity } : own;
		const strips = barStrips(entry);
		const view = viewBounds();
		const gap = 14;
		const spots = [
			{ x: box.x + box.width + gap, y: box.y + box.height / 2 - height / 2 },
			{ x: box.x + box.width + gap, y: box.y - height - gap / 2 },
			{ x: box.x + box.width / 2 - width / 2, y: box.y + box.height + gap },
			{ x: box.x, y: box.y + box.height + gap },
			{ x: box.x + box.width / 2 - width / 2, y: box.y - height - gap },
			{ x: box.x, y: box.y - height - gap },
			{ x: box.x - width - gap, y: box.y + box.height / 2 - height / 2 },
			{ x: box.x + box.width - width, y: box.y + box.height + gap },
		];
		const others = occupied(entry);
		const inRoom = (spot) => ({
			x: between(spot.x, room.x + 8, room.x + room.width - width - 8),
			y: between(spot.y, room.y + 8, room.y + room.height - height - 8),
			width,
			height,
		});
		// A box measured on nothing (no numbers) has no spots by it: the label goes at the view's corner.
		let best = inRoom({ x: scrollX + 16, y: scrollY + 16 });
		let bestScore = Infinity;
		for (const [index, spot] of spots.entries()) {
			if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y)) continue;
			const placed = inRoom(spot);
			const shifted = Math.abs(placed.x - spot.x) + Math.abs(placed.y - spot.y);
			const covers =
				others.reduce((sum, other) => sum + overlapArea(placed, other), 0) +
				strips.reduce((sum, strip) => sum + overlapArea(placed, strip) * 4, 0) +
				overlapArea(placed, box) * 3 +
				(wordsUnder(placed) * width * height) / 6;
			const seen = overlapArea(placed, view) >= width * height * 0.9 ? 0 : 4000;
			const score = covers + seen + shifted * 20 + index * 60;
			if (score < bestScore) {
				bestScore = score;
				best = placed;
			}
		}
		return { x: best.x, y: best.y };
	};

	/** Words typed out into an element, a letter at a time; it stops once `live` says a newer line has the element. */
	const typeInto = async (target, words, animate, live = () => true) => {
		if (!animate) {
			target.textContent = words;
			return;
		}
		const step = Math.max(8, Math.min(22, 1400 / Math.max(1, words.length)));
		for (let index = 1; index <= words.length; index += 1) {
			if (!live()) return;
			// A page hidden on the way gets the rest at once: its timers barely run.
			if (document.hidden) index = words.length;
			target.textContent = words.slice(0, index);
			if (index < words.length) await sleep(step);
		}
	};

	// --- Claude's pencil ---------------------------------------------------------------------------------------------

	function makePencil() {
		const group = svg("g", { class: "contextpen-pencil", opacity: 0 });
		group.innerHTML = `
			<g class="hold" transform="rotate(-38)">
				<g opacity="0.18" transform="translate(3 4)"><path d="M0 0 L11 -5 L50 -5 L50 5 L11 5 Z" fill="#000"/></g>
				<path d="M0 0 L11 -5 L11 5 Z" fill="#f2d3b0"/>
				<path d="M0 0 L4 -1.8 L4 1.8 Z" fill="#29292b"/>
				<rect x="11" y="-5" width="33" height="10" rx="1.2" fill="${COLORS.claude}"/>
				<rect x="11" y="-5" width="33" height="3.3" fill="#f7768e"/>
				<rect x="44" y="-5" width="5" height="10" fill="#b8b2a6"/>
				<rect x="49" y="-5" width="6" height="10" rx="2.2" fill="#ef9f9a"/>
			</g>`;
		group.style.transition = "opacity 220ms ease";
		return group;
	}

	const pencil = makePencil();
	const hold = pencil.querySelector(".hold");
	ink.append(pencil);
	let pencilAt = null;
	let pencilRest = null;

	/** The pencil as it writes, tip down, or turned over to rub out with the eraser on its end. */
	const grip = (end) => hold.setAttribute("transform", end === "eraser" ? "rotate(142) translate(-55 0)" : "rotate(-38)");

	const movePencil = (point) => {
		pencilAt = point;
		pencil.setAttribute("transform", `translate(${point.x} ${point.y})`);
	};

	const showPencil = () => {
		clearTimeout(pencilRest);
		ink.append(pencil);
		pencil.setAttribute("opacity", "1");
	};

	const restPencil = () => {
		clearTimeout(pencilRest);
		pencilRest = setTimeout(() => {
			pencil.setAttribute("opacity", "0");
			pencilAt = null;
			grip("tip");
		}, 1400);
	};

	const flyTo = async (point, ms = 420) => {
		showPencil();
		const bounds = viewBounds();
		const from = pencilAt ?? { x: bounds.x + bounds.width - 60, y: bounds.y + bounds.height - 30 };
		await frames(ms, (t) => {
			const eased = easeOut(t);
			const lift = Math.sin(Math.PI * t) * 26;
			movePencil({ x: from.x + (point.x - from.x) * eased, y: from.y + (point.y - from.y) * eased - lift });
		});
	};

	const lengthOf = (line) =>
		line.reduce((sum, point, index) => (index ? sum + Math.hypot(point.x - line[index - 1].x, point.y - line[index - 1].y) : 0), 0);

	/**
	 * Draws a mark a piece at a time: the ink grows behind the pencil's tip, thick in the middle and thin where it
	 * lands and lifts, as a hand makes it. Answers the points it covered, for the eraser.
	 */
	const trace = async (group, stroke, author) => {
		const hits = [];
		const look = { pen: stroke.pen, size: stroke.size, opacity: stroke.opacity };
		for (const piece of stroke.pieces) {
			const line = centerlineOf(piece);
			if (line.length < 2) continue;
			hits.push(...line);
			const path = inkPathEl(author, look);
			group.append(path);
			await flyTo(line[0], pencilAt ? 180 : 440);
			const duration = Math.min(900, Math.max(150, lengthOf(line) * 1.4));
			await frames(duration, (t) => {
				const drawn = partialLine(line, easeInOut(t));
				path.setAttribute("d", outlineOf(drawn, look, { last: t >= 1 }));
				movePencil(drawn.at(-1));
			});
			path.setAttribute("d", outlineOf(line, look));
		}
		return hits;
	};

	/** A tap of the pencil on something: a ring that spreads and goes, nothing left behind. */
	const tapAt = async (box) => {
		const point = { x: box.x + Math.min(24, box.width / 2), y: box.y + box.height / 2 };
		await flyTo(point, pencilAt ? 260 : 480);
		for (let ring = 0; ring < 2; ring += 1) {
			const circle = svg("circle", { cx: point.x, cy: point.y, r: 6, fill: "none", stroke: COLORS.claude, "stroke-width": 2.5 });
			ink.append(circle);
			frames(650, (t) => {
				circle.setAttribute("r", String(6 + easeOut(t) * 26));
				circle.setAttribute("opacity", String(1 - t));
			}).then(() => circle.remove());
			await sleep(260);
		}
	};

	/**
	 * Everything a mark shows, as one box on the page: its ink, its number, its words. Ink not drawn now (out of sight
	 * in its box, see clipInk) has no box; its number is kept where its target is.
	 */
	const entryBox = (entry) => {
		const boxes = [];
		if (entry.group?.childNodes.length && entry.group.style.display !== "none" && entry.group.getBBox().width) boxes.push(docBoxOf(entry.group));
		for (const element of [entry.badge, entry.note]) if (element?.isConnected) boxes.push(docBoxOf(element));
		return boxes.length ? unionBox(boxes) : null;
	};

	/** Claude rubbing a mark out: the pencil turned over, quick strokes across it while the ink fades. */
	const rubOut = async (entry) => {
		const box = entryBox(entry);
		if (!box) return;
		grip("eraser");
		const span = Math.min(box.width, 180);
		const left = box.x + box.width / 2 - span / 2;
		const middle = box.y + box.height / 2;
		const swing = Math.min(14, box.height / 3 + 4);
		await flyTo({ x: left, y: middle }, pencilAt ? 200 : 420);
		fadeEntry(entry);
		for (const [index, at] of [0.2, 0.85, 0.3, 0.75, 0.5].entries()) {
			const from = pencilAt;
			const to = { x: left + span * at, y: middle + (index % 2 ? -swing : swing) };
			await frames(100, (t) => movePencil({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }));
		}
	};

	// --- Targets Claude names ------------------------------------------------------------------------------------------

	const BLOCK_TAGS = /^(P|LI|H[1-6]|TD|TH|DT|DD|BLOCKQUOTE|FIGCAPTION|BUTTON|LABEL|DIV|SECTION|ARTICLE|HEADER|FOOTER|NAV|MAIN|ASIDE|FORM|TABLE|TR|UL|OL|BODY)$/;
	const blockOf = (node) => {
		let element = node.parentElement;
		while (element && !BLOCK_TAGS.test(element.tagName)) element = element.parentElement;
		return element;
	};

	/** A page's character in lower case, as long as that stays one character, so places in the text keep lining up. */
	const lowerOf = (character) => {
		const lower = character.toLowerCase();
		return lower.length === 1 ? lower : character;
	};
	/** What words are made of, to tell "Plan" from "Plans". */
	const WORDISH = /[\p{L}\p{N}_]/u;

	/** The page's words as last read, kept for the rest of the task; any change to the page lets them go sooner. */
	let wordIndex = null;
	const wordWatch = new MutationObserver(() => dropWordIndex());
	const dropWordIndex = () => {
		wordIndex = null;
		wordWatch.disconnect();
	};
	/**
	 * The page's words joined as they read, spaces collapsed, with where each character came from: which text node
	 * (`placeNode`, an index into `nodes`) and where in it (`placeOffset`). The space between two tags is a space in
	 * it, as is a line break or a picture: a menu's links are words apart, as "Shoes<br>Bags" is. See-through words
	 * are in it too, marked in `faint`. Read once for a draw and for all of a reload's marks, in one pass over the
	 * page.
	 */
	const wordsIndex = () => {
		if (wordIndex) return wordIndex;
		const seen = new Map();
		const nodes = textNodes(null, Infinity, { faint: true, seen, spaces: true });
		const faint = nodes.map((node) => node.nodeType === Node.TEXT_NODE && textState(node, seen) === FAINT);
		const parts = [];
		const placeNode = [];
		const placeOffset = [];
		let lastSpace = true;
		let lastBlock = null;
		for (let which = 0; which < nodes.length; which += 1) {
			const node = nodes[which];
			const block = blockOf(node);
			// Another block, or a line break or a picture: what follows is a word of its own.
			if ((block !== lastBlock || node.nodeType !== Node.TEXT_NODE) && !lastSpace) {
				parts.push(" ");
				placeNode.push(which);
				placeOffset.push(0);
				lastSpace = true;
			}
			lastBlock = block;
			if (node.nodeType !== Node.TEXT_NODE) continue;
			const raw = node.data;
			for (let index = 0; index < raw.length; index += 1) {
				const character = raw[index];
				if (/\s/.test(character)) {
					if (lastSpace) continue;
					parts.push(" ");
					lastSpace = true;
				} else {
					parts.push(lowerOf(character));
					lastSpace = false;
				}
				placeNode.push(which);
				placeOffset.push(index);
			}
		}
		wordIndex = { nodes, faint, joined: parts.join(""), placeNode, placeOffset };
		wordWatch.observe(document.body, { childList: true, characterData: true, attributes: true, subtree: true });
		setTimeout(dropWordIndex, 0);
		return wordIndex;
	};

	/** How far a box on the screen is from the view: 0 while any of it is in view. */
	const viewDistance = (box) => {
		const dx = box.x > innerWidth ? box.x - innerWidth : box.x + box.width < 0 ? -(box.x + box.width) : 0;
		const dy = box.y > innerHeight ? box.y - innerHeight : box.y + box.height < 0 ? -(box.y + box.height) : 0;
		return Math.hypot(dx, dy);
	};

	/** Whether some text sits in a box too small to show it, as a screen reader's 1 px words do. */
	const tucked = (node) => {
		for (let element = node.parentElement, depth = 0; element && element !== document.body && depth < 6; element = element.parentElement, depth += 1) {
			const box = element.getBoundingClientRect();
			if ((box.width < 2 || box.height < 2) && getComputedStyle(element).overflow !== "visible") return true;
		}
		return false;
	};

	/** The most places some words are looked at in, to pick the best: enough for any quote worth drawing on. */
	const MOST_PLACES = 200;

	/**
	 * Exact words on the page, across the nodes they're split over ("From <b>$89.00</b>/month" is three). Only whole
	 * words count ("Plan" isn't in "Plans"), and only where they show: see-through ones only when no place shows them
	 * (a section waiting to fade in as it's scrolled to). Every place is found, best first: inside `prefer`, then on
	 * the screen, then nearest it, then in the page's order; with `within`, only places inside it. Answers
	 * { range, count, others } (the other places, best first), or null.
	 */
	const findWords = (wanted, { prefer = null, within = null } = {}) => {
		const target = clean(wanted, 300).split("").map(lowerOf).join("");
		if (target.length < 2) return null;
		const { nodes, faint, joined, placeNode, placeOffset } = wordsIndex();
		const startsWord = WORDISH.test(target[0]);
		const endsWord = WORDISH.test(target.at(-1));
		// A word goes on from one letter to the next in the same element. An element's edge can end one with nothing
		// else between ("6:30 pm<small>75 min</small>", a row of links with no space between their tags), as the page's
		// styles part them.
		const runsOn = (a, b) => WORDISH.test(joined[a]) && WORDISH.test(joined[b]) && nodes[placeNode[a]].parentElement === nodes[placeNode[b]].parentElement;
		const found = [];
		for (let at = joined.indexOf(target); at >= 0 && found.length < MOST_PLACES; at = joined.indexOf(target, at + 1)) {
			const end = at + target.length;
			if (startsWord && at > 0 && runsOn(at - 1, at)) continue;
			if (endsWord && end < joined.length && runsOn(end - 1, end)) continue;
			const first = nodes[placeNode[at]];
			const last = nodes[placeNode[end - 1]];
			if (!first.isConnected || !last.isConnected || (within && !within.contains(first))) continue;
			const range = document.createRange();
			try {
				range.setStart(first, placeOffset[at]);
				range.setEnd(last, Math.min(last.data.length, placeOffset[end - 1] + 1));
			} catch {
				// The text changed since the page was read.
				continue;
			}
			const rects = [...range.getClientRects()].filter((rect) => rect.width >= 2 && rect.height >= 2);
			if (rects.length === 0 || tucked(first)) continue;
			found.push({
				range,
				order: found.length,
				faint: faint[placeNode[at]] || faint[placeNode[end - 1]],
				inside: Boolean(prefer?.contains(first)),
				distance: viewDistance(unionBox(rects)),
			});
		}
		const shown = found.filter((one) => !one.faint);
		const places = shown.length ? shown : found;
		if (places.length === 0) return null;
		places.sort((a, b) => Number(b.inside) - Number(a.inside) || a.distance - b.distance || a.order - b.order);
		return { range: places[0].range, count: places.length, others: places.slice(1) };
	};

	const lineBoxes = (rects) => {
		const lines = [];
		for (const rect of rects) {
			if (rect.width < 1) continue;
			const line = lines.find((one) => Math.abs(one.y + one.height / 2 - (rect.y + rect.height / 2)) < rect.height * 0.6);
			if (line) Object.assign(line, unionBox([line, rect]));
			else lines.push({ ...rect });
		}
		return lines;
	};

	/** Whether some text has these words in it as whole words: "plans" is in "our plans", not in "planscape". */
	const hasWords = (text, words) => {
		const startsWord = WORDISH.test(words[0] ?? "");
		const endsWord = WORDISH.test(words.at(-1) ?? "");
		for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
			const end = at + words.length;
			if (startsWord && at > 0 && WORDISH.test(text[at - 1])) continue;
			if (endsWord && end < text.length && WORDISH.test(text[end])) continue;
			return true;
		}
		return false;
	};

	/** The element whose name is these words (or holds them): a control before a heading, one in view before one away. */
	const byLabel = (wanted) => {
		const words = clean(wanted, 120).toLowerCase();
		if (!words) return null;
		const pool = [...document.querySelectorAll(`${INTERACTIVE},${BLOCKS},${CONTAINERS}`)].filter(
			(element) => !isOurs(element) && isVisible(element) && rectOf(element).width > 0 && elementShows(element) !== HIDDEN
		);
		const labels = new Map(pool.map((element) => [element, labelOf(element).toLowerCase()]));
		const rank = (element) => (element.matches(INTERACTIVE) ? 0 : /^H[1-6]$/.test(element.tagName) ? 1 : 2);
		// See-through ones come last, as far away as can be.
		const away = new Map();
		const awayOf = (element) => {
			if (!away.has(element)) away.set(element, elementShows(element) === FAINT ? Infinity : viewDistance(rectOf(element)));
			return away.get(element);
		};
		const exact = pool.filter((element) => labels.get(element) === words).sort((a, b) => rank(a) - rank(b) || awayOf(a) - awayOf(b));
		if (exact.length) return exact[0];
		const partial = pool
			.filter((element) => hasWords(labels.get(element), words))
			.sort((a, b) => rank(a) - rank(b) || awayOf(a) - awayOf(b) || labels.get(a).length - labels.get(b).length);
		return partial[0] ?? null;
	};

	/**
	 * Some ids on the page that share words with what was asked, most first, for another go after a miss. Only those
	 * that share one: none at all says nothing, rather than offer the page's first few things as close.
	 */
	const hintFor = (wanted) => {
		const words = String(wanted ?? "")
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter((word) => word.length > 2);
		if (words.length === 0) return "";
		const pool = [...document.querySelectorAll(`${INTERACTIVE},h1,h2,h3,h4,[data-ink-name],article`)].filter(
			(element) => !isOurs(element) && isVisible(element)
		);
		const scored = pool
			.map((element) => {
				const label = labelOf(element).toLowerCase();
				return { element, score: words.filter((word) => label.includes(word)).length };
			})
			.filter(({ score }) => score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 8);
		return scored.map(({ element }) => describe(element).context).join("; ");
	};

	const TEXTY = /^(H[1-6]|P|LI|TD|TH|DT|DD|BLOCKQUOTE|FIGCAPTION|LABEL|SPAN|STRONG|EM|SMALL|CAPTION|LEGEND|A)$/;

	/** Where an element's words are, line by line, for text; its box for anything else. Ink hugs what shows. */
	const contentRects = (element) => {
		if (TEXTY.test(element.tagName) && !element.querySelector("img,svg,video,canvas,button,input,table")) {
			const range = document.createRange();
			range.selectNodeContents(element);
			const lines = lineBoxes(
				[...range.getClientRects()].map((rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }))
			).filter((rect) => rect.width > 0 && rect.height > 0);
			if (lines.length) return lines;
		}
		return [rectOf(element)];
	};

	const elementTarget = (element, stored) => {
		const description = describe(element);
		return {
			ok: true,
			element,
			key: description.selector,
			rects: () => contentRects(element),
			description,
			stored: { selector: description.selector, ref: description.ref, load: LOAD, ...stored },
		};
	};

	/** A part of an element (a canvas, a picture) by where it is in it: x, y, width and height, each 0 to 1. */
	const regionTarget = (element, region, selector) => {
		const name = element instanceof HTMLCanvasElement ? canvasName(element) : describe(element).human;
		const where = regionWords(region).replace(/the frame$/, name);
		return {
			ok: true,
			element,
			key: `region:${selector}:${JSON.stringify(region)}`,
			rects: () => {
				const rect = rectOf(element);
				return [{ x: rect.x + region.x * rect.width, y: rect.y + region.y * rect.height, width: region.width * rect.width, height: region.height * rect.height }];
			},
			description: {
				human: where,
				context: `${where} (x ${percentOf(region.x)}–${percentOf(region.x + region.width)}, y ${percentOf(region.y)}–${percentOf(region.y + region.height)})`,
			},
			stored: { selector, region },
		};
	};

	/** A range's words as line boxes, read fresh each time. */
	const rangeLines = (range) => () => lineBoxes([...range.getClientRects()].map((rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height })));

	/**
	 * Exact words as a target, where they show best (see findWords). When other places say them too, `places` says
	 * how many and where the others are, so Claude can name one by its id instead.
	 */
	const wordsTarget = (wanted, options) => {
		const found = findWords(wanted, options);
		if (!found) return null;
		const { range } = found;
		const holder = meant(range.startContainer.parentElement);
		const place = holder ? describe(holder) : null;
		const quote = clean(wanted, 160);
		const whole = holder && place && place.label.toLowerCase() === quote.toLowerCase();
		const resolved = whole
			? elementTarget(holder, {})
			: {
					ok: true,
					element: range.startContainer.parentElement,
					key: `quote:${quote}`,
					rects: rangeLines(range),
					description: {
						human: `"${quote}"${place ? ` in ${place.human}` : ""}`,
						context: `the words "${quote}"${place ? ` in ${place.context}` : ""}`,
						ref: place?.ref,
					},
					stored: { quote, selector: place?.selector, ...(place ? { ref: place.ref, load: LOAD } : {}) },
					isWords: true,
				};
		if (found.count === 1) return resolved;
		const others = [...new Set(found.others.map((one) => meant(one.range.startContainer.parentElement)))].filter((one) => one && one !== holder);
		return {
			...resolved,
			places: {
				count: found.count,
				quote,
				chosen: whole ? place.context : place ? `the one in ${place.context}` : "the one nearest the view",
				others: others.slice(0, 3).map((one) => describe(one).context),
			},
		};
	};

	/** Several elements as one target, as a mark that named them all: drawn round together. */
	const elementsTarget = (elements) => {
		const named = elements.map((element) => describe(element));
		return {
			ok: true,
			element: elements[0],
			key: named.map((one) => one.selector).join(" + "),
			rects: () => elements.map(rectOf),
			description: { human: listed(named, "human"), context: listed(named, "context") },
			stored: {},
		};
	};

	/**
	 * A mark by its number, as what it marked: a drawn mark's own target; the person's words, looked for in what
	 * they were in; their region of a picture; the things they named. Only when none of those is on the page, the
	 * ink as it is. An arrow is about what it points to.
	 */
	const markTarget = async (target, { reveal, via }) => {
		const n = Number(target.mark);
		const entry = [...state.marks.values()].find((one) => one.mark.n === n);
		if (!entry) return { ok: false, error: `No mark ${target.mark} on the page.` };
		// A mark of another page of the site isn't on this one to draw on: its selector could name something else here.
		if (isElsewhere(entry)) return { ok: false, error: `Mark ${target.mark} is on another page of the site (${clean(entry.mark.page, 120)}), not the one showing now.` };
		const stored = { mark: target.mark };
		// Named by its number, the mark is what's meant: other places that say its words aren't listed.
		const as = ({ places: _places, ...found }) => ({
			...found,
			key: `mark:${n}`,
			stored,
			description: { ...found.description, context: `${found.description?.context ?? found.description?.human ?? `mark ${n}`} (mark #${n})` },
		});
		const { mark } = entry;
		if (mark.ink?.target) {
			// A mark drawn on a mark, drawn on again, goes round once: never back to itself.
			if (!via.includes(n)) {
				const again = await resolveTarget(mark.ink.target, { reveal, via: [...via, n] });
				if (again.ok) return as(again);
			}
		} else {
			const targets = mark.targets ?? [];
			const first = (mark.kind === "arrow" ? targets.at(-1) : targets[0]) ?? null;
			const holder = elementOfTarget(first);
			if (first?.quote) {
				const words = wordsTarget(first.quote, holder ? { within: holder } : {});
				if (words) return as(words);
			} else if (first?.region) {
				if (holder) return as(regionTarget(holder, first.region, first.selector ?? selectorOf(holder)));
			} else if (first && !first.part) {
				const named = (mark.kind === "arrow" ? [first] : targets).map(elementOfTarget).filter(Boolean);
				if (named.length === 1) return as(elementTarget(named[0], {}));
				if (named.length > 1) return as(elementsTarget(named));
			}
		}
		const group = entry.group;
		if (!group?.isConnected) return { ok: false, error: `Mark ${target.mark} isn't drawn on the page now.` };
		// Where the mark is drawn round (a quiet mark has no ink of its own), and never a box of nothing.
		const seen = () => (entry.live?.rects ? entry.live.rects() : [rectOf(group)]).filter((rect) => rect.width > 0 && rect.height > 0);
		if (!seen().length) return { ok: false, error: `Mark ${target.mark} isn't on the screen now.` };
		return {
			ok: true,
			key: `mark:${n}`,
			element: null,
			rects: seen,
			description: { human: `mark ${target.mark}`, context: `mark ${target.mark}` },
			stored,
		};
	};

	/**
	 * What Claude means by a target: an id from the outline ("e14"), a mark's number ({ mark: 2 }), a selector,
	 * exact words on the page, a label, or (for media) a time or a stretch of the timeline, which a surface
	 * answers. Its rects are read fresh each time, so a scroll in between doesn't throw the ink off. `via` is the
	 * marks a mark's target was looked for through.
	 */
	const resolveTarget = async (target, { reveal = false, via = [] } = {}) => {
		if (!target) return { ok: false, error: "Say what to mark." };
		for (const { element, handler } of state.surfaces) {
			// `reveal` is a fresh draw: a surface may move to it (a video seeks), never when ink is only kept in place.
			const found = await handler.resolveTarget?.(target, { reveal });
			// What a surface finds is on it: the mark's number and label keep to it (see roomOf).
			if (found) return found.ok ? { surface: element, ...found } : found;
		}
		if (target.thing) return thingTarget(String(target.thing));
		if (target.mark) return markTarget(target, { reveal, via });
		// Exact words come first: a stored quote also names the element it was in, which is only its fallback.
		const wanted = target.quote ?? target.text;
		if (wanted) {
			const words = target.quote ? wordsTarget(wanted, { prefer: elementOfTarget(target) }) : null;
			if (words) return words;
			const element = byLabel(wanted);
			if (element) return elementTarget(element, {});
			if (!target.selector && !target.ref) {
				return { ok: false, error: `Couldn't find "${clean(wanted, 60)}" on the page.`, hint: hintFor(wanted) };
			}
		}
		// The element a kept id names, while this load of the page gave it: a selector could name another by now.
		const live = target.ref && (!target.selector || target.load === LOAD) ? elementOfRef(target.ref) : null;
		if (live && target.region) return regionTarget(live, target.region, target.selector ?? selectorOf(live));
		if (live) return elementTarget(live, {});
		// A selector outlasts a reload; an id from the outline is only good until the page reloads.
		if (target.selector) {
			let element = null;
			try {
				element = document.querySelector(target.selector);
			} catch {
				return { ok: false, error: `${target.selector} isn't a selector.` };
			}
			if (element && target.region) return regionTarget(element, target.region, target.selector);
			if (element) return elementTarget(element, {});
			if (!target.ref) return { ok: false, error: `Nothing matches ${target.selector}.` };
		}
		if (target.ref) {
			const element = elementOfRef(target.ref);
			if (!element) return { ok: false, error: `No ${target.ref} on the page now. Read the outline again for its id.` };
			return elementTarget(element, {});
		}
		return { ok: false, error: "Say what to mark: an id like e14, exact words, or a mark like #2." };
	};

	/** Whether a box's content scrolls on an axis: the person can scroll it that way, and there's more than shows. */
	const scrollsOn = (element, style, axis) =>
		axis === "y"
			? /^(auto|scroll|overlay)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1
			: /^(auto|scroll|overlay)$/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1;

	/**
	 * How far a view has to scroll on an axis for a box to show in it: 0 when it shows already. Down, the box goes to
	 * the middle, or one taller than most of the view goes in from its top, a little below the view's; one that
	 * already covers most of the view stays. Across, as little as brings it in. In the window (`edges`), a box shows
	 * only clear of the top and of the bottom, where the dock is.
	 */
	const scrollNeed = (box, view, axis, edges) => {
		const start = axis === "y" ? box.y - view.y : box.x - view.x;
		const size = axis === "y" ? box.height : box.width;
		const room = axis === "y" ? view.height : view.width;
		if (axis === "x") {
			if (start >= 0 && start + size <= room) return 0;
			const margin = Math.max(0, Math.min(16, (room - size) / 2));
			return size > room || start < 0 ? start - margin : start + size - (room - margin);
		}
		const tall = size > room * 0.8;
		const fits = edges ? start >= room * 0.1 && start + size <= room * 0.82 : start >= 0 && start + size <= room;
		const covers = tall && start <= room * 0.1 && start + size >= room * 0.5;
		if (fits || covers) return 0;
		return tall ? start - room * 0.1 : start + size / 2 - room / 2;
	};

	/**
	 * The scrolls that bring a box on the screen into view, as { scroller, left, top } (the window's scroller is
	 * null): each box it scrolls in, the nearest first, then the window. Each counts the scrolls before it. Nothing
	 * round something fixed on the screen moves it, so they stop there.
	 */
	const scrollsFor = (box, element) => {
		const plan = [];
		const clamp = (value, most) => Math.min(Math.max(value, 0), Math.max(0, most));
		let at = { ...box };
		const page = document.scrollingElement ?? document.documentElement;
		// The body's overflow is the window's while the root's is visible: then the body doesn't scroll itself.
		const rootStyle = getComputedStyle(document.documentElement);
		const bodyOwn = rootStyle.overflowX !== "visible" || rootStyle.overflowY !== "visible";
		for (let node = element instanceof Element ? element : null; node && node !== page && node !== document.documentElement; node = node.parentElement ?? node.getRootNode?.().host ?? null) {
			const style = getComputedStyle(node);
			const scrolls = node !== element && (node !== document.body || bodyOwn);
			const down = scrolls && scrollsOn(node, style, "y");
			const across = scrolls && scrollsOn(node, style, "x");
			if (down || across) {
				const rect = node.getBoundingClientRect();
				const view = { x: rect.left + node.clientLeft, y: rect.top + node.clientTop, width: node.clientWidth, height: node.clientHeight };
				const top = down ? clamp(node.scrollTop + scrollNeed(at, view, "y", false), node.scrollHeight - node.clientHeight) : node.scrollTop;
				const left = across ? clamp(node.scrollLeft + scrollNeed(at, view, "x", false), node.scrollWidth - node.clientWidth) : node.scrollLeft;
				if (Math.abs(top - node.scrollTop) >= 1 || Math.abs(left - node.scrollLeft) >= 1) plan.push({ scroller: node, left, top });
				at = { ...at, x: at.x - (left - node.scrollLeft), y: at.y - (top - node.scrollTop) };
			}
			if (style.position === "fixed") return plan;
		}
		const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
		const top = clamp(scrollY + scrollNeed(at, view, "y", true), page.scrollHeight - page.clientHeight);
		const left = clamp(scrollX + scrollNeed(at, view, "x", true), page.scrollWidth - page.clientWidth);
		if (Math.abs(top - scrollY) >= 1 || Math.abs(left - scrollX) >= 1) plan.push({ scroller: null, left, top });
		return plan;
	};

	/**
	 * Scrolls what's being marked into view: `rects` (read fresh, on the screen), with `also` when both fit in the
	 * view (an arrow's tail, with its head). Through every box `element` scrolls in, as well as the window, so a
	 * target in a scrolling panel shows too. Waits for the scrolling to settle, and answers whether what's marked is
	 * still out of sight.
	 */
	const bringIntoView = async (rects, { also = null, element = null, smooth = true } = {}) => {
		const boxOf = (read) => {
			const boxes = read().filter((rect) => finiteBox(rect) && (rect.width > 0 || rect.height > 0));
			return boxes.length ? unionBox(boxes) : null;
		};
		const own = boxOf(rects);
		if (!own) return { offscreen: true };
		const both = also ? boxOf(() => [...rects(), ...also()]) : null;
		const box = both && both.height <= innerHeight * 0.8 ? both : own;
		const plan = scrollsFor(box, element);
		const behavior = smooth && !document.hidden ? "smooth" : "instant";
		for (const { scroller, left, top } of plan) (scroller ?? window).scrollTo({ left, top, behavior });
		if (plan.length && behavior === "smooth") {
			// Settled once every box it scrolls is where it was sent, or has stopped (one that snaps stops at a place of
			// its own), or what's marked holds still a few ticks. A box still short of its place then (a busy page draws
			// few frames, and a smooth scroll can take seconds) goes the rest of the way at once: the ink goes where
			// what it marks ends up.
			const going = new Set(plan.map(({ scroller }) => scroller ?? document));
			const stopped = (event) => going.delete(event.target === document.documentElement ? document : event.target);
			const arrived = () =>
				plan.every(({ scroller, left, top }) => Math.abs((scroller ? scroller.scrollLeft : scrollX) - left) < 1 && Math.abs((scroller ? scroller.scrollTop : scrollY) - top) < 1);
			document.addEventListener("scrollend", stopped, true);
			let last = null;
			let still = 0;
			const started = performance.now();
			try {
				while (going.size && still < 3 && !arrived() && !document.hidden && performance.now() - started < 1200) {
					await sleep(50);
					const now = boxOf(rects);
					still = now && last && Math.abs(now.x - last.x) < 0.5 && Math.abs(now.y - last.y) < 0.5 ? still + 1 : 0;
					last = now;
				}
			} finally {
				document.removeEventListener("scrollend", stopped, true);
			}
			if (going.size && !arrived()) for (const { scroller, left, top } of plan) (scroller ?? window).scrollTo({ left, top, behavior: "instant" });
		}
		const now = boxOf(rects);
		return { offscreen: !now || now.y >= innerHeight || now.y + now.height <= 0 || now.x >= innerWidth || now.x + now.width <= 0 };
	};

	const CLAUDE_VERBS = {
		circle: "circled",
		underline: "underlined",
		box: "boxed",
		highlight: "highlighted",
		arrow: "drew an arrow to",
		check: "ticked",
		cross: "crossed out",
		range: "marked",
		point: "pointed at",
	};

	/**
	 * Draws a generated mark (Claude's, or a timeline range of the person's): resolve, then ink. Answers the targets
	 * it resolved, so the caller needn't look for them again, and with `reveal`, whether what it marks is still out
	 * of sight after scrolling to it. A mark with no number yet (Claude's) takes one as its badge goes on.
	 */
	const renderGenerated = async (mark, { animate, reveal = false }) => {
		const target = await resolveTarget(mark.ink.target, { reveal });
		if (!target.ok) return { ok: false, error: target.error, hint: target.hint };
		const from = mark.ink.from ? await resolveTarget(mark.ink.from, { reveal }) : null;
		if (from && !from.ok) return { ok: false, error: from.error, hint: from.hint };
		// Only boxes made of numbers, round something: what has no place on the screen (a sound's hidden video, a menu
		// closed again) measures as nothing, or as the screen's corner.
		const measured = (resolved) => resolved.rects().filter((rect) => finiteBox(rect) && (rect.width > 0 || rect.height > 0));
		const seen = reveal
			? await bringIntoView(() => measured(target), { also: from ? () => measured(from) : null, element: target.element ?? from?.element ?? null, smooth: animate })
			: null;
		const rects = measured(target).map(toDoc);
		if (rects.length === 0) return { ok: false, error: "That isn't on the screen." };
		const fromRects = from ? measured(from).map(toDoc) : null;
		if (fromRects && fromRects.length === 0) return { ok: false, error: "Where the arrow starts isn't on the screen." };
		const box = unionBox(rects);
		const fromBox = fromRects ? unionBox(fromRects) : null;
		const kind = mark.ink.kind;
		const seed = mark.ink.seed ?? seedOf(`${kind}:${target.key}`);
		const author = mark.author;
		const drawn = { ok: true, box, description: target.description, target, from, offscreen: Boolean(seen?.offscreen) };
		const numbered = () => {
			if (!mark.n) mark.n = nextNumber();
		};
		if (kind === "point") {
			if (animate) await tapAt(box);
			return drawn;
		}
		// A surface that shows its marks its own way (a timeline's regions) gets no ink: the mark keeps its place, its
		// menu and its visibility, and Claude's pencil only taps where it is.
		const quiet = Boolean(target.drawsItself);
		const stroke = quiet
			? null
			: kind === "arrow" && fromBox
				? arrowBetween(fromBox, box, seed)
				: inkStroke(kind, box, viewBounds(), seed, kind === "underline" || kind === "highlight" ? rects : null);
		const group = svg("g", { "data-mark": mark.id });
		if (mark.time?.at !== undefined) group.setAttribute("data-at", String(mark.time.at));
		ink.append(group);
		const entry = state.marks.get(mark.id) ?? { mark, group: null, badge: null, note: null, hits: [] };
		entry.mark = mark;
		entry.group?.remove();
		entry.group = group;
		entry.shift = { x: 0, y: 0 };
		entry.pinned = isPinned(target.element) || isPinned(from?.element);
		// What the ink was drawn round, so that when the page moves the ink only moves with it (see follow).
		entry.live = { rects: target.rects, element: target.element ?? null, fromRects: from?.rects ?? null, fromElement: from?.element ?? null, surface: target.surface ?? null };
		entry.drawnBox = box;
		entry.drawnFromBox = fromBox;
		entry.failed = false;
		entry.anchorHidden = false;
		entry.quiet = quiet;
		state.marks.set(mark.id, entry);
		// The person, or Claude, can erase the mark while the pencil is still on it.
		const erased = () => state.marks.get(mark.id) !== entry;
		if (quiet) {
			if (animate && author === "claude") await tapAt(box);
			entry.hits = [];
			// The number stays, unseen, where the menu and the reading open from; the surface shows its own.
			numbered();
			if (!entry.badge) entry.badge = badgeEl(mark);
			entry.badge.classList.add("quiet");
			entry.badge.textContent = String(mark.n);
			entry.badge.style.left = `${Math.max(12, box.x)}px`;
			entry.badge.style.top = `${Math.max(12, box.y - 16)}px`;
			entry.note?.remove();
			entry.note = null;
			applyVisibility(entry);
			return drawn;
		}
		const look = { pen: stroke.pen === "pencil" && author === "person" ? "marker" : stroke.pen, size: stroke.size, opacity: stroke.opacity };
		entry.drawing = animate && author === "claude";
		try {
			entry.hits = entry.drawing ? await trace(group, { ...stroke, ...look }, author) : drawPieces(group, stroke.pieces, author, look);
			if (erased()) {
				group.remove();
				return { ok: false, error: "The mark was erased while it was being drawn." };
			}
			numbered();
			if (!entry.badge) entry.badge = badgeEl(mark);
			entry.badge.textContent = String(mark.n);
			// Its number and label keep to the page, or to the surface it's on.
			const room = roomOf(entry);
			const corner = kind === "range" ? { x: box.x, y: box.y - 16 } : { x: box.x - 6, y: box.y - 6 };
			entry.badge.style.left = `${between(corner.x, room.x + 12, room.x + room.width - 12)}px`;
			entry.badge.style.top = `${between(corner.y, room.y + 12, room.y + room.height - 12)}px`;
			fitAnswer(entry, room);
			const words = author === "claude" ? mark.ink.label : mark.note;
			if (words) {
				if (!entry.note) entry.note = author === "claude" ? noteEl("claude") : inkTextEl(entry);
				const said = entry.note.querySelector(".said");
				said.textContent = words;
				const spot = author === "person" && mark.stroke?.text ? mark.stroke.text : labelSpot(entry.note, box, entry);
				placeNote(entry.note, spot, room);
				if (entry.drawing) {
					said.textContent = "";
					await flyTo({ x: spot.x - 4, y: spot.y + 14 }, 260);
					await typeInto(said, words, true);
					if (erased()) {
						dropEntry(entry);
						return { ok: false, error: "The mark was erased while it was being drawn." };
					}
				}
			}
		} finally {
			entry.drawing = false;
		}
		clipInk(entry);
		applyVisibility(entry);
		return drawn;
	};

	/** A number given back by a draw that failed after taking it, while no later mark has taken the next. */
	const giveBack = (n) => {
		if (n && state.seq === n) state.seq = n - 1;
	};

	const claudeDraw = async (cmd) => {
		const kind = CLAUDE_VERBS[cmd.kind] ? cmd.kind : "circle";
		const id = newMarkId();
		const draft = {
			id,
			// No number until its badge goes on (see renderGenerated): a draw that fails takes none, and a tap never has one.
			n: 0,
			board: state.board,
			author: "claude",
			kind,
			reading: "",
			note: cmd.label ?? "",
			time: cmd.target?.at !== undefined ? { at: cmd.target.at } : cmd.target?.from !== undefined ? { from: cmd.target.from, to: cmd.target.to } : undefined,
			ink: { kind, target: cmd.target, from: cmd.from, label: cmd.label ?? "" },
			status: "drawn",
			...madeHere(),
		};
		state.busy += 1;
		syncPresence();
		try {
			let result;
			try {
				// Drawn by hand while someone can see the page; at once when nobody can (a hidden pane is throttled).
				result = await renderGenerated(draft, { animate: document.visibilityState === "visible", reveal: true });
			} catch (error) {
				result = { ok: false, error: `Couldn't draw that: ${clean(error?.message ?? error, 200)}` };
			}
			if (!result.ok) {
				// Nothing of it is left on the page, and its number goes to the next mark.
				const failed = state.marks.get(id);
				if (failed) {
					dropEntry(failed);
					state.marks.delete(id);
				}
				giveBack(draft.n);
				refreshTray();
				return { ok: false, error: result.error, hint: result.hint };
			}
			const verb = CLAUDE_VERBS[kind];
			const { target, from } = result;
			const reading =
				kind === "arrow" && from?.ok
					? `drew an arrow from ${from.description.human} to ${result.description.human}`
					: `${verb} ${result.description.human}`;
			const context =
				kind === "arrow" && from?.ok
					? `drew an arrow from ${from.description.context} to ${result.description.context}`
					: `${verb} ${result.description.context}`;
			// Words said in more than one place: which one this is, and the others' ids, so Claude can pick another.
			const places = target?.places;
			const note = places
				? `${places.count} places say "${places.quote}"; ${verb} ${places.chosen}.${places.others.length ? ` Others: ${places.others.join("; ")}.` : ""} To mark another, name it by its id from the outline.`
				: null;
			// Drawn, though the person can't see it: scrolling didn't bring it into their view.
			const unseen = result.offscreen ? { offscreen: true } : {};
			if (kind === "point") return { ok: true, drew: context, ...(note ? { note } : {}), ...unseen };
			const mark = {
				...draft,
				reading,
				context,
				targets: [result.description],
				ink: {
					...draft.ink,
					target: target?.ok ? { ...cmd.target, ...target.stored } : cmd.target,
					...(from?.ok ? { from: { ...cmd.from, ...from.stored } } : {}),
				},
			};
			const entry = state.marks.get(id);
			if (!entry) {
				giveBack(mark.n);
				return { ok: false, error: "The person erased the mark while it was being drawn." };
			}
			entry.mark = mark;
			entry.madeOn = saidBy([target?.element, from?.element]);
			refreshTray();
			return { ok: true, drew: context, mark, ...(note ? { note } : {}), ...unseen };
		} finally {
			state.busy -= 1;
			syncPresence();
			restPencil();
		}
	};

	// --- The person's marks ---------------------------------------------------------------------------------------------

	/**
	 * Marks on their way to the hub, one call at a time for each, so what follows a mark (its note, its frame)
	 * lands after it. A mark the hub has is `stored`; one that couldn't reach it is sent again when the line is back.
	 */
	const sending = new Map();
	let toldOffline = false;
	/**
	 * What this page changed that the hub hasn't heard yet (it was away): marks as they stand here, and erasures. They
	 * go first when the hub is back, before its copies could put the page's own changes back.
	 */
	const unsynced = new Set();
	const unsyncedClears = new Set();
	/** Why the hub didn't keep marks, each said once: a board that's full says so for its first mark, not for each. */
	const toldRefused = new Set();
	/**
	 * Why the hub refused something, to follow a colon: "Not kept: this board has 500 marks already…". A sentence's
	 * first word loses its capital; a name ("Claude", "ContextPen") or a short form ("API") keeps it.
	 */
	const reasonOf = (answer) => {
		const words = clean(answer?.error, 200) || "the hub turned it down";
		const first = /^[^\s,.:;!?]*/.exec(words)[0];
		return /^[A-Z][a-z]*$/.test(first) && first !== "I" && first !== "Claude" ? `${words[0].toLowerCase()}${words.slice(1)}` : words;
	};
	/** A mark's number and title say whether the hub kept it, and the tray and the counts follow. */
	const syncRefused = (entry) => {
		entry.badge?.classList.toggle("refused", Boolean(entry.refused));
		if (entry.badge) entry.badge.title = awayTitle(entry, entry.badge.title);
		refreshTray();
	};
	/**
	 * A mark to the hub. One the hub refuses (a board that's full, a page it won't take marks from) is `refused`, with
	 * why: listed as not kept, left out of what Send sends and counts, and not sent again on its own, until a Retry or
	 * a change gets it kept. With `retry`, the person asked, and hears how it went either way.
	 */
	const sendMark = (mark, extra = {}, { retry = false } = {}) => {
		const before = sending.get(mark.id) ?? Promise.resolve();
		const sent = before
			.then(() => {
				const board = state.board;
				// No board yet (a page of the person's own makes it as it loads): the mark waits, and goes once there is one.
				if (!board) return { offline: true, waiting: true };
				if (state.forgotten) return { refused: true, forgotten: true };
				return post("/api/marks", { ...mark, ...extra, board }).then((answer) => (boardGone(answer, board) ? { ...answer, forgotten: true } : answer));
			})
			.then((answer) => {
				if (answer.offline) unsynced.add(mark.id);
				else unsynced.delete(mark.id);
				const entry = state.marks.get(mark.id);
				if (answer.id && entry) {
					entry.stored = true;
					const { httpStatus: _status, refused: _refused, ...kept } = answer;
					if (kept.n !== entry.mark.n) upsert(kept);
					if (entry.refused) {
						// What kept it out is over: should it happen again, it's said again.
						toldRefused.delete(entry.refused);
						delete entry.refused;
						syncRefused(entry);
						if (retry) toast(`Mark ${entry.mark.n} is kept now`);
					}
				} else if (answer.refused && !answer.forgotten && entry) {
					const why = reasonOf(answer);
					entry.refused = why;
					syncRefused(entry);
					if (retry || !toldRefused.has(why)) {
						toldRefused.add(why);
						toast(`Your mark wasn't kept: ${why}`, { action: "Show", run: () => openTray() });
					}
				}
				if (answer.offline && !answer.waiting && (retry || !toldOffline)) {
					toldOffline = true;
					toast("Can't reach the ContextPen hub: your marks stay here and go when it's back");
				}
				if (sending.get(mark.id) === sent) sending.delete(mark.id);
				return answer;
			});
		sending.set(mark.id, sent);
		return sent;
	};
	/** The tray's Retry: a mark the hub didn't keep, sent again. */
	const retryMark = (id) => {
		const entry = state.marks.get(id);
		if (entry) sendMark(entry.mark, {}, { retry: true });
	};
	const afterSent = (mark, then) => Promise.resolve(sending.get(mark.id)).then(() => then?.(mark));

	/** Marks taken off this page lately, so a late word from the hub about one doesn't bring it back. */
	const forgotten = new Set();
	/**
	 * Marks this page erased itself: the hub tells every page of the board, this one too, and that echo can come after
	 * an Undo has put the mark back. It's already done here, so it's let go.
	 */
	const ownClears = new Map();
	const OWN_CLEAR_MS = 10_000;
	const forget = (id) => {
		forgotten.add(id);
		if (forgotten.size > 300) forgotten.delete(forgotten.values().next().value);
	};

	/** What ⌘Z can take back, newest last: marks the person made, and marks erased or cleared. */
	const history = [];
	const remember = (step) => {
		history.push(step);
		if (history.length > 40) history.shift();
	};

	const round1 = (value) => Math.round(value * 10) / 10;

	const addPersonMark = (found, { tool, points, pieces, text = null, shape = null }) => {
		const anchorBox = found.anchor ? toDoc(rectOf(found.anchor)) : null;
		// Drawn while a recording is open for review: a mark at that moment of it.
		const moment = state.moment?.(found) ?? null;
		// Drawn on a state held with F: a mark on the page as it is in that state.
		const inState = heldWords();
		const start = shape ? shapePoints(shape)[0] : tool === "box" ? { x: Math.min(points[0].x, points.at(-1).x), y: Math.min(points[0].y, points.at(-1).y) } : points[0];
		const badge = tool === "text" && text ? { x: text.x - 12, y: text.y + 6 } : { x: start.x - 10, y: start.y - 10 };
		const mark = {
			id: newMarkId(),
			n: nextNumber(),
			board: state.board,
			author: "person",
			kind: found.kind ?? (tool === "pen" ? classifyStroke(points) : tool),
			reading: `${moment ? `${found.reading} at ${moment.words} of the recording` : found.reading}${inState?.reading ?? ""}`,
			context: `${moment ? `${found.context} at ${moment.words} of the recording` : found.context}${inState?.context ?? ""}`,
			...(moment ? { recording: moment.recording } : madeHere()),
			targets: found.targets.map(keptTarget),
			where: found.where ?? null,
			time: found.time,
			region: found.region,
			covers: found.covers,
			note: found.note ?? "",
			status: "pending",
			stroke: {
				...(shape ? { shape: roundShape(shape) } : {}),
				pieces: pieces.map((piece) => ({
					...piece,
					points: piece.points.map((point) => ({
						x: round1(point.x),
						y: round1(point.y),
						...(point.pressure !== undefined ? { pressure: Math.round(point.pressure * 100) / 100 } : {}),
					})),
				})),
				badge,
				// Its size too: ink far along a wide anchor is fitted to it again once it's narrower (see anchorShift).
				anchor: anchorBox && found.anchor ? { selector: selectorOf(found.anchor), ...anchorBox } : null,
				text,
			},
		};
		renderFreehand(mark, { anchorEl: mark.stroke.anchor ? found.anchor : null });
		sendMark(mark);
		remember({ type: "added", ids: [mark.id] });
		refreshTray();
		return mark;
	};

	/** A mark a surface made (a stretch of a timeline, a clip): drawn, sent, and its note asked for unless `edit` is false. */
	const addMark = async (partial, { edit = true } = {}) => {
		const mark = {
			id: newMarkId(),
			n: nextNumber(),
			board: state.board,
			author: "person",
			note: "",
			status: "pending",
			targets: [],
			...(partial.recording ? {} : madeHere()),
			...partial,
		};
		// A mark with no ink (a comment on a recording) is kept and listed; its place is where it was made.
		state.marks.set(mark.id, { mark, group: null, badge: null, note: null, hits: [], shift: { x: 0, y: 0 }, quiet: !mark.ink });
		if (mark.ink) await renderGenerated(mark, { animate: false });
		await sendMark(mark);
		remember({ type: "added", ids: [mark.id] });
		refreshTray();
		const entry = state.marks.get(mark.id);
		// A mark that couldn't be drawn (its place isn't on the screen) is kept, with no reading to show by it. With its
		// note box open, the box says what it reads as.
		if (entry?.badge && edit) editNote(mark.id, { withReading: true });
		else if (entry?.badge) {
			showReading(entry);
			hideReading({ soon: true, after: 4500 });
		}
		return mark;
	};

	/** Whether a mark shows now (see applyVisibility): one hidden at its moment, or out of sight in its box, doesn't. */
	const isShown = (entry) => entry.shown !== false;

	const fadeEntry = (entry) => {
		for (const element of [entry.group, entry.badge, entry.note]) {
			if (!element) continue;
			element.style.transition = "opacity 260ms ease";
			element.style.opacity = "0";
		}
	};

	const dropEntry = (entry) => {
		entry.group?.remove();
		entry.badge?.remove();
		entry.note?.remove();
		entry.clipEl?.remove();
		entry.clipEl = null;
	};

	/** Takes a mark off this page (the hub is told elsewhere): faded out, then gone. */
	const removeLocal = (id, { fade = true } = {}) => {
		if (picked?.id === id) unpick();
		forget(id);
		const entry = state.marks.get(id);
		if (!entry) return;
		state.marks.delete(id);
		if (editor?.markId === id) closeEditor(false);
		if (reading?.markId === id) hideReading();
		// A hidden page's timers are throttled hard: with nobody watching, the ink goes at once.
		if (fade && document.visibilityState === "visible") {
			fadeEntry(entry);
			setTimeout(() => dropEntry(entry), 280);
		} else dropEntry(entry);
		refreshTray();
	};

	/** Erases marks from the page and the hub, remembered so ⌘Z (or Undo) puts them back. */
	const eraseMarks = (ids, { words } = {}) => {
		const gone = ids
			.map((id) => state.marks.get(id)?.mark)
			.filter(Boolean)
			.map((mark) => structuredClone(mark));
		if (gone.length === 0) return;
		const arriving = gone.map((mark) => sending.get(mark.id));
		// Only marks the hub kept go into its history: one it refused it never had.
		const archived = gone.filter((mark) => !state.marks.get(mark.id)?.refused).length;
		for (const mark of gone) removeLocal(mark.id);
		// After any of them still on its way, so the hub doesn't keep one it hears of after the clear. The clear waits
		// in each mark's line too, so an Undo straight after reaches the hub after it, never before.
		for (const mark of gone) ownClears.set(mark.id, Date.now() + OWN_CLEAR_MS);
		const cleared = Promise.all(arriving)
			.then(() => post("/api/clear", { board: state.board, ids: gone.map((mark) => mark.id) }))
			.then((answer) => {
				for (const mark of gone) {
					unsynced.delete(mark.id);
					if (answer?.offline) unsyncedClears.add(mark.id);
				}
			})
			.catch(() => {});
		for (const mark of gone) sending.set(mark.id, cleared);
		cleared.then(() => {
			for (const mark of gone) if (sending.get(mark.id) === cleared) sending.delete(mark.id);
		});
		const step = { type: "removed", marks: gone, archived };
		remember(step);
		// Erased marks go into the board's history; Undo takes them back out.
		state.history += archived;
		toast(words ?? (gone.length === 1 ? "Erased a mark" : `Erased ${gone.length} marks`), { action: "Undo", run: () => undoStep(step) });
	};

	const removeMark = (id) => eraseMarks([id]);

	const clearAll = (who = "all") => {
		const ids = [...state.marks.values()].filter((entry) => who === "all" || entry.mark.author === who).map((entry) => entry.mark.id);
		if (ids.length === 0) {
			toast("Nothing to clear");
			return;
		}
		const whose = who === "claude" ? "Claude's " : who === "person" ? "your " : "";
		// Marks of the site's other pages are cleared with the rest, unseen from here: the line says how many.
		const away = ids.filter((id) => state.marks.get(id)?.elsewhere).length;
		eraseMarks(ids, { words: `Cleared ${ids.length} ${whose}mark${ids.length === 1 ? "" : "s"}${away ? `, ${away} of them on other pages of the site` : ""}` });
	};

	/**
	 * Takes one step back: a mark the person made comes off; marks erased or cleared come back as they were; a note
	 * goes back to what it said, on the mark it's on.
	 */
	const applyUndo = async (step) => {
		if (step.type === "edited") {
			const entry = state.marks.get(step.before.id);
			if (entry) restoreMark(entry, step.before);
			toast("Undone");
			return;
		}
		if (step.type === "noted") {
			const entry = state.marks.get(step.id);
			if (!entry) return void toast("That mark isn't on the page now");
			const { mark } = entry;
			// Words on the page with none before can't be: the text tool's mark is its words.
			if (mark.kind === "text" && !step.before.note) return void toast("Nothing to undo");
			if (mark.stroke) mark.stroke.text = step.before.text ? { ...step.before.text } : null;
			if (mark.note !== step.before.note) setNote(step.id, step.before.note, null, { record: false });
			else {
				// Only where the words sat changed: they go back there.
				if (mark.stroke) placeFreehand(entry);
				sendMark(mark);
			}
			toast("Undone");
			return;
		}
		if (step.type === "added") {
			for (const id of step.ids) {
				const arriving = sending.get(id);
				removeLocal(id);
				// With the hub out of reach, it hears of it with this page's other erasures when it's back (see hello), so
				// the mark doesn't still go to Claude.
				Promise.resolve(arriving)
					.then(() => post(`/api/marks/${id}`, undefined, "DELETE"))
					.then((answer) => {
						unsynced.delete(id);
						if (answer.offline) unsyncedClears.add(id);
					});
			}
			toast("Undone");
			return;
		}
		for (const mark of [...step.marks].sort((a, b) => a.n - b.n)) {
			forgotten.delete(mark.id);
			await upsert(mark, { fromHub: false });
			await sendMark(mark);
		}
		state.history = Math.max(0, state.history - (step.archived ?? step.marks.length));
		toast(step.marks.length === 1 ? "Put the mark back" : `Put ${step.marks.length} marks back`);
	};

	const undo = () => {
		// A note's step on a mark that's gone since (Claude cleared it) has nothing left to take back.
		let step = history.pop();
		while (step?.type === "noted" && !state.marks.has(step.id)) step = history.pop();
		if (!step) {
			toast("Nothing to undo");
			return;
		}
		applyUndo(step);
	};

	/** The toast's Undo: the step it was shown for, wherever that is in the history now. */
	const undoStep = (step) => {
		const index = history.indexOf(step);
		if (index < 0) return;
		history.splice(index, 1);
		applyUndo(step);
	};

	/**
	 * A note's words changed (or its place): the ink text follows, and a sent mark goes to Claude again. It's a step
	 * of its own for ⌘Z, unless `record` is false (Undo putting it back).
	 */
	const setNote = (id, words, at, { record = true } = {}) => {
		const entry = state.marks.get(id);
		if (!entry) return;
		const { mark } = entry;
		const note = cleanNote(words, 1000);
		if (mark.kind === "text" && !note) {
			removeMark(id);
			return;
		}
		// Where the words sit, against the mark's anchor. A caret closed empty moves nothing and sends nothing.
		const textAt = at && mark.stroke && note ? { x: at.x - (entry.shift?.x ?? 0), y: at.y - (entry.shift?.y ?? 0) } : null;
		const moved = Boolean(textAt) && (mark.stroke.text?.x !== textAt.x || mark.stroke.text?.y !== textAt.y);
		if (note === mark.note && !moved) return;
		const before = { note: mark.note ?? "", text: mark.stroke?.text ? { ...mark.stroke.text } : null };
		if (moved) mark.stroke.text = textAt;
		const changed = note !== mark.note;
		mark.note = note;
		if (mark.kind === "text" && mark.where) {
			mark.reading = `wrote "${clean(note, 120)}" on ${mark.where.human}`;
			mark.context = `wrote "${clean(note, 300)}" on ${mark.where.context}`;
		}
		if (note && !entry.note && !entry.quiet) entry.note = inkTextEl(entry);
		if (entry.note) {
			if (note) entry.note.querySelector(".said").textContent = note;
			else {
				entry.note.remove();
				entry.note = null;
			}
		}
		if (mark.stroke) placeFreehand(entry);
		else if (entry.note && entry.group) placeNote(entry.note, labelSpot(entry.note, docBoxOf(entry.group), entry), roomOf(entry));
		entry.badge.title = awayTitle(entry, `${mark.reading}${note && mark.kind !== "text" ? ` — "${note}"` : ""}`);
		if (changed) {
			// New words go to Claude again, even on a mark it already has.
			mark.status = "pending";
			entry.badge.classList.remove("sent");
		}
		sendMark(mark, changed ? { resend: true } : {});
		refreshTray();
		if (!record) return;
		// ⌘Z takes the note back, not the mark (nor a newer one).
		const step = { type: "noted", id, before, after: { note, text: mark.stroke?.text ? { ...mark.stroke.text } : null } };
		remember(step);
		const text = mark.kind === "text";
		const done = !changed ? (text ? "Moved the words" : "Moved the note") : text ? "Changed the words" : note ? "Note saved" : "Note taken off";
		toast(done, { action: "Undo", run: () => undoStep(step) });
	};

	// --- Typing on the page --------------------------------------------------------------------------------------------

	let editor = null;

	/**
	 * Typing on the page: a caret where the person clicked (or by the stroke they just drew), their words in ink as
	 * they type them. Enter keeps the words, Shift+Enter starts a line, Esc lets them go, and clicking away keeps
	 * them too. `fresh` is the caret by a mark just drawn, where a tool's letter may be the tool (see armTentative).
	 * Beside the box, on its `side` away from the mark, `about` (what the mark just made reads as) and, where there's
	 * a keyboard, the keys.
	 */
	const openEditor = ({ at, room = pageBox(), initial = "", placeholder, markId = null, onDone, focusLater = false, fresh = false, about = null, side = "below" }) => {
		closeEditor(true);
		const element = document.createElement("div");
		element.className = "ink-text person editing";
		element.contentEditable = "plaintext-only";
		if (element.contentEditable !== "plaintext-only") element.contentEditable = "true";
		element.spellcheck = false;
		element.setAttribute("role", "textbox");
		element.setAttribute("aria-label", placeholder);
		if (about) element.setAttribute("aria-description", about);
		element.dataset.placeholder = placeholder;
		element.dataset.captionAt = side;
		element.textContent = initial;
		element.style.left = `${at.x}px`;
		element.style.top = `${at.y}px`;
		/** What's shown beside the box keeps to the room right of where the box starts, in the window and its room. */
		const captionRoom = () => {
			const view = seenBounds();
			element.style.setProperty("--caption-room", `${Math.max(160, Math.min(view.x + view.width, room.x + room.width) - at.x - 10)}px`);
		};
		captionRoom();
		/** The keys, where there's a keyboard: ⌫ erases a mark just made only while its note box is empty. */
		const syncCaption = () => {
			const keys = matchMedia("(pointer: fine)").matches
				? ["Enter keeps it", markId && !initial && !clean(element.textContent, 4) ? "⌫ erases the mark" : null, Recognition ? "hold ⌥ to speak" : null].filter(Boolean).join(" · ")
				: "";
			const caption = [about, keys].filter(Boolean).join("\n");
			if (caption) element.dataset.caption = caption;
			else delete element.dataset.caption;
		};
		syncCaption();
		layer.append(element);
		const focus = () => {
			element.focus({ preventScroll: true });
			const selection = root.getSelection?.() ?? getSelection();
			const range = document.createRange();
			range.selectNodeContents(element);
			range.collapse(false);
			selection?.removeAllRanges();
			selection?.addRange(range);
		};
		editor = { element, onDone, markId, at, focus: focusLater ? focus : null, fresh, tentative: null };
		element.addEventListener("keydown", (event) => {
			if (!element.isConnected) return;
			event.stopPropagation();
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				closeEditor(true);
			} else if (event.key === "Escape") {
				event.preventDefault();
				closeEditor(false);
			} else if ((event.key === "Backspace" || event.key === "Delete") && markId && !initial && !event.repeat && !clean(element.textContent, 4)) {
				// A note opened empty and still empty: ⌫ takes the mark away too, as deleting an empty comment does.
				// Holding ⌫ down to clear words never runs on into the mark; ⌘Z brings it back.
				event.preventDefault();
				closeEditor(false);
				removeMark(markId);
			}
		});
		element.addEventListener("keyup", (event) => event.stopPropagation());
		element.addEventListener("pointerdown", (event) => event.stopPropagation());
		// A note grows as it's typed: it wraps onto more lines within the room it has, and moves left only when
		// there's too little room to wrap in, and up only when it would run past the foot of its room (the page's end,
		// which a note never makes longer, or a stage's). It keeps that place once done.
		fitNote(element, at.x, room);
		element.addEventListener("input", () => {
			syncCaption();
			// More than the tool's letter: it's a note being written, and the tool goes back.
			if (editor?.element === element && editor.tentative && element.textContent !== editor.tentative.letter) cancelTentative();
			if (fitNote(element, at.x, room) < NOTE_LEAST) {
				at.x = Math.max(Math.max(scrollX, room.x) + 8, roomRight(room) - 12 - NOTE_LEAST);
				element.style.left = `${at.x}px`;
				fitNote(element, at.x, room);
				captionRoom();
			}
			const over = at.y + element.offsetHeight - (room.y + room.height - 8);
			if (over > 0) {
				at.y = Math.max(room.y + 8, at.y - over);
				element.style.top = `${at.y}px`;
			}
		});
		if (Recognition) {
			let listening = null;
			let starting = null;
			const stopListening = () => {
				clearTimeout(starting);
				starting = null;
				listening?.stop();
				listening = null;
			};
			element.addEventListener("keydown", (event) => {
				// ⌥ with another key (⌥← a word back, ⌥⌫) is editing; ⌥ held alone a moment is speaking.
				if (event.key !== "Alt") return void (starting && !listening && stopListening());
				if (listening || starting || event.repeat) return;
				event.preventDefault();
				starting = setTimeout(() => {
					starting = null;
					if (!element.isConnected) return;
					// Speaking is writing a note: a tool's letter before it stays a letter.
					if (editor?.element === element) cancelTentative();
					listening = dictate(element, focus);
				}, 250);
			});
			element.addEventListener("keyup", (event) => {
				if (event.key === "Alt") stopListening();
			});
			editor.stop = stopListening;
		}
		element.addEventListener("blur", () => {
			if (editor?.element === element) closeEditor(true);
		});
		if (!focusLater) ownFrame(focus);
		return element;
	};

	/** Speech into a note as it's heard, after what was typed; the browser asks for the microphone the first time. */
	const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
	/** What went wrong speaking a note, by the browser's word for it, and what to do. */
	const SPEECH_ERRORS = {
		"no-speech": "Didn't hear anything: speak while you hold ⌥",
		"audio-capture": "No microphone could be used: check one is connected and not in use, then hold ⌥ again",
		network: "Couldn't reach the browser's speech service: check the connection, or type the note",
		"not-allowed": "The microphone isn't allowed on this page: allow it in the browser's site settings, then hold ⌥ again",
		"service-not-allowed": "This browser doesn't allow speaking a note here: type it instead",
		"language-not-supported": "This browser can't hear notes in your language: type it instead",
		aborted: "Listening stopped: hold ⌥ to speak again",
	};
	/**
	 * The recognition listening now: one ⌥ held again straight away takes over from the last, which then says
	 * nothing.
	 */
	let hearing = null;
	const dictate = (element, caretToEnd) => {
		const recognition = new Recognition();
		hearing = recognition;
		recognition.continuous = true;
		recognition.interimResults = true;
		recognition.lang = navigator.language || "en-US";
		const before = (element.textContent ?? "").trim();
		recognition.onresult = (event) => {
			const heard = [...event.results].map((result) => result[0].transcript).join("").trim();
			element.textContent = [before, heard].filter(Boolean).join(" ");
			caretToEnd();
			// As typing does: the note box fits the words, and stops saying ⌫ would erase the mark.
			element.dispatchEvent(new Event("input"));
		};
		recognition.onerror = (event) => {
			if (hearing === recognition) toast(SPEECH_ERRORS[event.error] ?? "Speaking a note didn't work this time: hold ⌥ to try again, or type it");
		};
		recognition.onend = () => {
			if (hearing !== recognition) return;
			hearing = null;
			element.classList.remove("listening");
		};
		element.classList.add("listening");
		try {
			recognition.start();
		} catch {
			hearing = null;
			element.classList.remove("listening");
			toast("Speaking a note didn't start: hold ⌥ to try again");
		}
		return recognition;
	};

	const closeEditor = (keep) => {
		if (!editor) return;
		const { element, onDone, at, stop, tentative } = editor;
		editor = null;
		// The microphone goes off with the note box.
		stop?.();
		// A tool's letter that stays a letter (kept with Enter, let go with Esc) wasn't the tool: the tool goes back.
		if (tentative) restoreTool(tentative);
		const words = keep ? cleanNote(element.innerText ?? element.textContent, 1000) : null;
		element.remove();
		onDone?.(words, at);
	};

	/** What a tool's letter in the caret by a fresh mark will do, as the caret says while it holds the letter. */
	const TOOL_HINTS = {
		pointer: "Pointer: click the page",
		pen: "Pen: drag to draw",
		arrow: "Arrow: drag between two things",
		box: "Box: drag round things",
		text: "Text: click where to type",
		eraser: "Eraser: drag over a mark",
	};
	/**
	 * A tool's letter typed into the empty caret by a mark just drawn: the person may be picking the tool to draw the
	 * next mark, or starting a note. It types, as a note's first letter would, and the tool is in hand: the next press
	 * anywhere but the caret draws with it and the letter goes; more typing, Enter or Esc keep the letter a letter.
	 * Answers whether it took the key.
	 */
	const armTentative = (event) => {
		if (!editor?.fresh || editor.tentative || editor.element.textContent !== "") return false;
		if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return false;
		// A page that keeps its letters (window.contextpen = { keys: false }, or this one: see claimKeys) has no tool
		// letter to mean.
		if (canvasHook()?.keys === false || claimed(event)) return false;
		const tool = KEY_TOOLS[event.key.toLowerCase()];
		if (!tool) return false;
		editor.tentative = { tool, letter: event.key, before: { tool: state.tool, locked: state.locked, picked: picked?.id ?? null } };
		setTool(tool);
		editor.element.dataset.hint = `${TOOL_HINTS[tool]} · or keep typing a note`;
		return true;
	};
	/** The tool that was in hand before a tool's letter that turned out to be a note's. */
	const restoreTool = (tentative) => {
		setTool(tentative.before.tool, { locked: tentative.before.locked });
		if (tentative.before.picked) pick(tentative.before.picked);
	};
	/** The letter in the caret is a note's first after all (more was typed, or spoken). */
	const cancelTentative = () => {
		const tentative = editor?.tentative;
		if (!tentative) return;
		editor.tentative = null;
		delete editor.element.dataset.hint;
		restoreTool(tentative);
	};

	/** The room a note being written starts with: a line, as wide as a note runs before it wraps. */
	const NOTE_START = { width: NOTE_WIDTH, height: 26 };

	/** A mark's ink where it is on the page now (its number, for a mark with none), with the points it covers. */
	const markInk = (entry) => {
		const shift = entry.shift ?? { x: 0, y: 0 };
		const hits = (entry.hits ?? []).map((point) => ({ x: point.x + shift.x, y: point.y + shift.y }));
		const drawn = hits.length ? strokeBox(hits) : entry.group?.childNodes.length && entry.group.getBBox().width ? docBoxOf(entry.group) : null;
		const badge = entry.badge?.isConnected ? docBoxOf(entry.badge) : null;
		return { box: drawn ?? badge, hits, badge, shift };
	};

	/**
	 * Where to show what goes beside a note while it's written: on its side away from the mark (over it when the mark
	 * is below, under it when the mark is above), else under it, or over it when the dock or the window's edge leaves
	 * no room under it.
	 */
	const sideAway = (spot, size, box) => {
		const view = seenBounds();
		const floor = dock.getClientRects().length ? Math.min(docBoxOf(dock).y, view.y + view.height) : view.y + view.height;
		const roomAbove = spot.y - 64 >= view.y;
		const roomBelow = spot.y + size.height + 64 <= floor;
		const across = box && spot.x < box.x + box.width && spot.x + size.width > box.x;
		if (across && spot.y + size.height <= box.y + box.height / 2) return roomAbove ? "above" : "below";
		if (across && spot.y >= box.y + box.height / 2) return "below";
		return roomBelow || !roomAbove ? "below" : "above";
	};

	/**
	 * Where a note goes by a mark, as a hand would write it: just right of what was drawn, else below it, above it or
	 * left of it; an arrow's by its tail, on the side away from where it points, so the arrow runs from the words to
	 * what they're about (by its head only when the tail has no room). Of those, the first in the window that covers
	 * neither the mark nor other marks, their numbers and notes, nor the dock, and as little of the page's words as it
	 * can. Answers where, and the note's `side` away from the mark.
	 */
	const noteSpot = (entry) => {
		const { width, height } = NOTE_START;
		const { box, hits, badge, shift } = markInk(entry);
		if (!box) return { x: scrollX + 16, y: scrollY + 16, side: "below" };
		const gap = 12;
		const shape = entry.mark.stroke?.shape;
		let spots;
		if (shape?.type === "arrow") {
			const from = { x: shape.from.x + shift.x, y: shape.from.y + shift.y };
			const to = { x: shape.to.x + shift.x, y: shape.to.y + shift.y };
			const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
			const along = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
			/** A note beyond one end of the arrow, away from the other. */
			const beyond = (end, away, more = 0) => {
				const reach = (Math.abs(along.x) * width) / 2 + (Math.abs(along.y) * height) / 2 + gap + more;
				return { x: end.x + away * along.x * reach - width / 2, y: end.y + away * along.y * reach - height / 2 };
			};
			spots = [
				beyond(from, -1),
				// Clear of the mark's number, which sits at the tail too.
				beyond(from, -1, 26),
				{ x: from.x - width - gap, y: from.y - height / 2 },
				{ x: from.x - width / 2, y: from.y - height - gap },
				{ x: from.x - width / 2, y: from.y + gap },
				{ x: from.x + gap, y: from.y + gap },
				beyond(to, 1),
			];
		} else {
			spots = [
				{ x: box.x + box.width + gap, y: box.y - 8 },
				{ x: box.x + box.width + gap, y: box.y + box.height / 2 - height / 2 },
				{ x: box.x, y: box.y + box.height + 10 },
				{ x: box.x, y: box.y - height - 10 },
				{ x: box.x - width - gap, y: box.y - 8 },
				{ x: box.x + box.width - width, y: box.y + box.height + 10 },
				// A line further off, past a link or a line of words right by the mark.
				{ x: box.x, y: box.y + box.height + height + 18 },
				{ x: box.x, y: box.y - 2 * height - 18 },
			];
		}
		const others = occupied(entry);
		for (const one of state.marks.values()) {
			if (one !== entry && one.badge?.isConnected && one.badge.style.visibility !== "hidden") others.push(docBoxOf(one.badge));
		}
		// The dock and Send stay put over the page, as do the page's own bars (a sticky header): a note under them can't be
		// read.
		const kit = [...[dock, sendButton].filter((element) => element.getClientRects().length).map(docBoxOf), ...barStrips(entry)];
		// A closed shape covers what's inside it; a line, an arrow or a tap only its ink.
		const closed = shape?.type === "box" || entry.mark.kind === "loop" || entry.mark.kind === "scribble";
		// In the window, where the mark was just drawn; and in the page as it is without the kit's own, or in the
		// surface the mark is on (a video's frame, not the list beside it).
		const view = seenBounds();
		const room = roomOf(entry);
		const left = Math.max(8, Math.max(view.x, room.x) + 8);
		const top = Math.max(8, Math.max(view.y, room.y) + 8);
		const right = Math.min(view.x + view.width, room.x + room.width) - 8;
		const bottom = Math.min(view.y + view.height, room.y + room.height) - 8;
		let best = null;
		let bestScore = Infinity;
		for (const [index, spot] of spots.entries()) {
			if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y)) continue;
			const placed = { x: between(spot.x, left, right - width), y: between(spot.y, top, bottom - height), width, height };
			const covers =
				others.reduce((sum, other) => sum + overlapArea(placed, other), 0) +
				kit.reduce((sum, other) => sum + overlapArea(placed, other) * 4, 0) +
				(badge ? overlapArea(placed, badge) * 3 : 0) +
				(closed ? overlapArea(placed, box) * 3 : 0) +
				hits.filter((point) => holds(placed, point)).length * 160 +
				// A note is written over the page's words where it must, but not on its links and buttons: it would take
				// their clicks.
				(wordsUnder(placed, 4) * width * height) / 40;
			const shifted = Math.abs(placed.x - spot.x) + Math.abs(placed.y - spot.y);
			const score = covers + shifted * 12 + index * 60;
			if (score < bestScore) {
				bestScore = score;
				best = placed;
			}
		}
		const spot = best ?? { x: box.x + box.width + gap, y: box.y };
		return { x: spot.x, y: spot.y, side: sideAway(spot, NOTE_START, box) };
	};

	/** A reading as a sentence of its own: "Boxed the button …". */
	const sentence = (words) => (words ? `${words[0].toUpperCase()}${words.slice(1)}` : "");

	/**
	 * Opens a mark's note to type into: where it already is, or by the mark when it has none yet. `fresh` is a mark
	 * just drawn (see openEditor); `withReading` shows what the mark reads as beside the note box, in place of the
	 * reading pill, which would sit where the box does.
	 */
	const editNote = (id, { focusLater = false, fresh = false, withReading = fresh } = {}) => {
		const entry = state.marks.get(id);
		if (!entry || entry.mark.author !== "person") return;
		const kept = entry.note ? { x: parseFloat(entry.note.style.left), y: parseFloat(entry.note.style.top) } : null;
		const spot = kept ? { ...kept, side: sideAway(kept, { width: entry.note.offsetWidth, height: entry.note.offsetHeight }, markInk(entry).box) } : noteSpot(entry);
		const at = { x: spot.x, y: spot.y };
		entry.note?.classList.add("away");
		if (withReading && reading?.markId === id) hideReading();
		openEditor({
			at,
			room: roomOf(entry),
			side: spot.side,
			initial: entry.mark.note ?? "",
			placeholder: entry.mark.kind === "text" ? "Type" : "Add a note",
			about: withReading && entry.mark.kind !== "text" ? sentence(awayTitle(entry, entry.mark.reading)) : null,
			markId: id,
			focusLater,
			fresh,
			onDone: (words) => {
				entry.note?.classList.remove("away");
				if (words !== null) setNote(id, words, at);
			},
		});
	};

	/** The text tool: a caret where the person clicked; the words become a mark on what's under them. */
	const startText = (point) => {
		const client = { x: point.x - scrollX, y: point.y - scrollY };
		const at = { x: point.x - 3, y: point.y - 14 };
		openEditor({
			at,
			room: roomAt(point),
			placeholder: "Type a note",
			onDone: (words) => {
				if (!words) return;
				// On a surface (a video's frame) the surface says where; on the page, the element under the caret. A surface
				// that answers false has nothing to mark there (a sound's stage, a file that's gone), and has said why.
				let fromSurface = null;
				for (const { element, handler } of state.surfaces) {
					if (!handler.readStroke || !holds(rectOf(element), client)) continue;
					const answer = handler.readStroke({ tool: "text", points: [point], element });
					if (answer === false) return;
					fromSurface = answer || null;
					if (fromSurface) break;
				}
				const found = fromSurface ?? readPoint("wrote on", client);
				const place = fromSurface ? null : found.targets[0];
				const where = fromSurface
					? { human: found.reading.replace(/^wrote on /, ""), context: found.context.replace(/^wrote on /, "") }
					: place
						? { human: place.human, context: place.context }
						: { human: "the page", context: "the page" };
				const mark = addPersonMark(
					{
						...found,
						kind: "text",
						// The words as they were typed, line by line; what the mark reads as is one line.
						note: cleanNote(words),
						where,
						reading: `wrote "${clean(words, 120)}" on ${where.human}`,
						context: `wrote "${clean(words, 300)}" on ${where.context}`,
					},
					{ tool: "text", points: [point], pieces: [], text: at }
				);
				afterSent(mark, found.afterMark);
				const entry = state.marks.get(mark.id);
				if (entry) {
					showReading(entry);
					hideReading({ soon: true, after: 3500 });
				}
			},
		});
	};

	// --- What a mark reads as, shown by it ------------------------------------------------------------------------------

	let reading = null;
	let readingTimer = null;

	/** A pill over a mark's number with what Claude reads for it; on a click, a note and an eraser too. */
	const showReading = (entry, { menu = false } = {}) => {
		clearTimeout(readingTimer);
		reading?.pill.remove();
		const { mark } = entry;
		const pill = document.createElement("div");
		pill.className = `reading-pill ${mark.author}`;
		const canSend = menu && isOpenMark(mark) && !entry.refused && !sendsElsewhere();
		const canRetry = menu && Boolean(entry.refused);
		pill.innerHTML = `<span class="num ${mark.author}">${mark.n}</span><span class="words"></span>${
			menu
				? `${canSend ? '<button type="button" data-do="send">Send</button>' : ""}${canRetry ? '<button type="button" data-do="retry">Retry</button>' : ""}${mark.author === "person" ? '<button type="button" data-do="note">Note</button>' : ""}<button type="button" data-do="erase">Erase</button>`
				: ""
		}`;
		pill.querySelector(".words").textContent = awayTitle(entry, `${mark.author === "claude" ? "Claude " : ""}${mark.reading}`);
		pill.addEventListener("pointerdown", (event) => event.stopPropagation());
		pill.addEventListener("mouseenter", () => clearTimeout(readingTimer));
		pill.addEventListener("mouseleave", () => hideReading({ soon: true }));
		// Its Send: the kit's own button, or on a page with scripts of its own, the hub's frame over the same words.
		const sendSlot = pill.querySelector('[data-do="send"]');
		if (sendSlot) {
			const face = markSend(mark.id, { className: "act", done: () => hideReading() });
			face.dataset.do = "send";
			sendSlot.replaceWith(face);
		}
		pill.querySelector('[data-do="retry"]')?.addEventListener("click", () => {
			hideReading();
			retryMark(mark.id);
		});
		pill.querySelector('[data-do="note"]')?.addEventListener("click", () => {
			hideReading();
			editNote(mark.id);
		});
		pill.querySelector('[data-do="erase"]')?.addEventListener("click", () => {
			hideReading();
			removeMark(mark.id);
		});
		layer.append(pill);
		const badge = docBoxOf(entry.badge);
		const { offsetWidth: width, offsetHeight: height } = pill;
		const view = seenBounds();
		// Over the mark's number and in the window while the number is: below it when there's no room above.
		const inView = overlapArea(badge, view) > 0;
		const left = inView ? Math.min(Math.max(badge.x - 4, view.x + 8), view.x + view.width - width - 8) : Math.min(badge.x - 4, pageBox().width - width - 8);
		const above = badge.y - height - 8;
		pill.style.left = `${Math.max(8, left)}px`;
		pill.style.top = `${!inView || above >= view.y + 8 ? Math.max(8, above) : badge.y + badge.height + 8}px`;
		reading = { pill, markId: mark.id, isPicked: menu };
	};

	const hideReading = ({ soon = false, after = 700 } = {}) => {
		clearTimeout(readingTimer);
		const close = () => {
			reading?.pill.remove();
			reading = null;
		};
		if (soon) readingTimer = setTimeout(close, after);
		else close();
	};

	// --- Tools and drawing ------------------------------------------------------------------------------------------------

	const activeTool = () => (state.holding ? "pen" : state.tool);

	/** Each tool by its letter and by its place on the dock, as Excalidraw counts them. */
	const KEY_TOOLS = {
		v: "pointer",
		1: "pointer",
		p: "pen",
		2: "pen",
		a: "arrow",
		3: "arrow",
		r: "box",
		b: "box",
		4: "box",
		t: "text",
		5: "text",
		e: "eraser",
		6: "eraser",
	};

	/** A key as the keys card shows it, from "hold <kbd>D</kbd>": what's in <kbd> as keys, the rest as words. */
	const keysOf = (markup) => {
		const parts = [];
		const pattern = /<kbd>([\s\S]*?)<\/kbd>/gi;
		let last = 0;
		for (let match = pattern.exec(markup); match; match = pattern.exec(markup)) {
			if (match.index > last) parts.push(document.createTextNode(markup.slice(last, match.index)));
			const key = document.createElement("kbd");
			key.textContent = match[1];
			parts.push(key);
			last = pattern.lastIndex;
		}
		if (last < markup.length) parts.push(document.createTextNode(markup.slice(last)));
		return parts;
	};
	/** A group of keys for the keys card: a title over rows of [keys, words]. */
	const keyGroup = (title, rows) => {
		const group = document.createElement("div");
		group.className = "group";
		const heading = document.createElement("h3");
		heading.textContent = title;
		const list = document.createElement("dl");
		for (const row of rows.slice(0, 30)) {
			if (!Array.isArray(row)) continue;
			const keys = document.createElement("dt");
			keys.append(...keysOf(String(row[0] ?? "")));
			const words = document.createElement("dd");
			words.textContent = clean(row[1], 160);
			list.append(keys, words);
		}
		group.append(heading, list);
		return group;
	};
	const keyGroups = keysCard.querySelector(".groups");
	/** The review's own keys (see recording-review.js), listed while a recording is reviewed. */
	const reviewKeys = keyGroup("Reviewing a recording", [
		["<kbd>Space</kbd> <kbd>K</kbd>", "Play or pause it"],
		["<kbd>←</kbd> <kbd>→</kbd>", "Back or on a frame (Shift: 100 ms)"],
		["<kbd>,</kbd> <kbd>.</kbd>", "Back or on a frame"],
		["<kbd>Home</kbd> <kbd>End</kbd>", "To its start or its end"],
		["<kbd>Esc</kbd>", "Let go of what's chosen, then close it"],
	]);
	reviewKeys.hidden = true;
	keyGroups.append(reviewKeys);
	/** The page's own groups of keys, by their titles: one added again under the same title is brought up to date. */
	const pageKeys = new Map();

	/** Keys the page keeps for itself (see claimKeys): sets of keys, and tests of a key's event. */
	const claims = [];
	/** Whether the page always keeps a key: the keys card leaves it out, and the kit's own pill doesn't offer it. */
	const claimedKey = (key) => claims.some((claim) => claim instanceof Set && claim.has(key));
	/** Whether the page keeps this key now: a listed key pressed alone, or one its test takes. A test that throws keeps nothing. */
	const claimed = (event) => {
		const key = String(event.key ?? "").toLowerCase();
		const alone = !event.metaKey && !event.ctrlKey && !event.altKey;
		return claims.some((claim) => {
			if (claim instanceof Set) return alone && claim.has(key);
			try {
				return Boolean(claim(event));
			} catch {
				return false;
			}
		});
	};

	/** The keys card as it stands: the review's keys and the page's above the kit's, the kit's without what the page keeps. */
	const syncKeys = () => {
		for (const keys of keysCard.querySelectorAll("dl.marking dt")) {
			const keyed = [...keys.querySelectorAll("kbd[data-key]")];
			if (!keyed.length) continue;
			for (const key of keyed) key.hidden = claimedKey(key.dataset.key);
			// A row whose every key is the page's goes; with one of two left (1 for V), it says that one.
			const gone = keyed.every((key) => key.hidden);
			keys.hidden = gone;
			if (keys.nextElementSibling) keys.nextElementSibling.hidden = gone;
		}
		reviewKeys.hidden = !review;
		keysCard.classList.toggle("grouped", [...keyGroups.children].some((group) => !group.hidden));
	};

	const toggleKeys = (show = keysCard.hidden) => {
		if (show) syncKeys();
		keysCard.hidden = !show;
	};

	/** Hides the ink to see the page as it is, marks kept; H again, or any new mark, brings it back. */
	const toggleInk = (show = state.inkHidden) => {
		state.inkHidden = !show;
		ink.style.visibility = show ? "" : "hidden";
		layer.style.visibility = show ? "" : "hidden";
		toast(show ? "Ink shown" : "Ink hidden · H shows it");
	};

	const syncTools = () => {
		const tool = activeTool();
		for (const button of dock.querySelectorAll("[data-tool]")) {
			button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
			button.classList.toggle("locked", button.dataset.tool === tool && state.locked && tool !== "pointer" && tool !== "eraser");
		}
		capture.classList.toggle("on", tool !== "pointer");
		capture.classList.toggle("text", tool === "text");
		capture.classList.toggle("eraser", tool === "eraser");
		if (tool !== "text") hover.style.display = "none";
	};

	const setTool = (tool, { locked = false } = {}) => {
		if (tool !== "pointer") unpick();
		state.tool = tool;
		// The eraser stays in hand until put down: rubbing out is rarely one stroke.
		state.locked = locked || tool === "eraser";
		syncTools();
	};

	let lastClick = { tool: null, at: 0 };
	dock.addEventListener("click", (event) => {
		const button = event.target.closest("button");
		if (!button) return;
		if (button.dataset.tool) {
			const tool = button.dataset.tool;
			const now = performance.now();
			const isDouble = lastClick.tool === tool && now - lastClick.at < 350;
			lastClick = { tool, at: now };
			setTool(tool, { locked: isDouble && tool !== "pointer" });
		}
		if (button.dataset.action === "record") {
			if (recorder.isRecording()) stopRecording();
			else toggleRecordMenu();
		}
		if (button.dataset.action === "clear") clearAll();
		if (button.dataset.action === "send") sendNow();
		if (button.dataset.action === "reload") location.reload();
		if (button.dataset.action === "keys") toggleKeys();
		if (button.dataset.action === "tray") {
			state.trayOpen = !state.trayOpen;
			refreshTray();
		}
	});

	const docPoint = (event) => ({
		x: event.clientX + scrollX,
		y: event.clientY + scrollY,
		...(event.pointerType === "pen" ? { pressure: event.pressure } : {}),
	});

	const ERASE_REACH = 12;

	/** Whether the eraser at a point touches a mark: its ink, its number or its words. */
	const touches = (entry, point) => {
		if (entry.quiet) return false;
		// Ink cut off by the box its target scrolls in doesn't show there, so there's nothing there to rub out.
		const cut = entry.cutDoc;
		if (cut && (point.x < cut.left || point.x > cut.right || point.y < cut.top || point.y > cut.bottom)) return false;
		const shift = entry.shift ?? { x: 0, y: 0 };
		for (const hit of entry.hits ?? []) {
			const dx = hit.x + shift.x - point.x;
			const dy = hit.y + shift.y - point.y;
			if (Math.abs(dx) < ERASE_REACH && Math.abs(dy) < ERASE_REACH && Math.hypot(dx, dy) < ERASE_REACH) return true;
		}
		for (const element of [entry.badge, entry.note]) {
			if (!element?.isConnected) continue;
			const box = docBoxOf(element);
			if (point.x >= box.x - 4 && point.x <= box.x + box.width + 4 && point.y >= box.y - 4 && point.y <= box.y + box.height + 4) return true;
		}
		if (!entry.hits?.length && entry.group?.childNodes.length) return holds(docBoxOf(entry.group), point);
		return false;
	};

	const eraseAt = (drawing, point) => {
		for (const entry of state.marks.values()) {
			if (drawing.erased.has(entry.mark.id) || !isShown(entry)) continue;
			if (!touches(entry, point)) continue;
			drawing.erased.add(entry.mark.id);
			for (const element of [entry.group, entry.badge, entry.note]) if (element) element.style.opacity = "0.22";
		}
	};

	/**
	 * A stroke called off before it ended (the browser took its pointer, or the pointer went without a word): its ink
	 * goes, and the marks the eraser had faded on the way come back as they were.
	 */
	const cancelStroke = () => {
		const drawing = state.drawing;
		state.drawing = null;
		if (!drawing) return;
		if (drawing.tool === "arrow") endAim();
		drawing.group.remove();
		for (const id of drawing.erased) {
			const entry = state.marks.get(id);
			if (!entry) continue;
			for (const element of [entry.group, entry.badge, entry.note]) if (element) element.style.opacity = "";
			// A resolved mark's faded look is its own.
			syncResolved(entry);
		}
	};

	capture.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		// One stroke at a time, by the pointer that started it: a second finger, or a palm by a pen, doesn't take it
		// over. One whose pointer has let go of it unheard is called off for the new one.
		if (state.drawing) {
			if (state.drawing.pointer !== event.pointerId && capture.hasPointerCapture(state.drawing.pointer)) return;
			cancelStroke();
		}
		event.preventDefault();
		closeEditor(true);
		hideReading();
		capture.setPointerCapture(event.pointerId);
		if (state.inkHidden) toggleInk(true);
		const tool = activeTool();
		const group = svg("g", { class: "live" });
		ink.append(group);
		const point = docPoint(event);
		state.drawing = { tool, pointer: event.pointerId, points: [point], group, seed: Math.floor(Math.random() * 1e9), pressure: event.pointerType === "pen", erased: new Set() };
		if (tool === "eraser") eraseAt(state.drawing, point);
	});

	/** What the person is drawing, drawn as they go: ink of weight for the pen, the shape for an arrow or a box. */
	const drawLive = (drawing) => {
		const { group, points, tool } = drawing;
		const first = points[0];
		const last = points.at(-1);
		if (tool === "eraser") {
			let trail = group.firstChild;
			if (!trail) {
				trail = svg("path");
				strokeStyle(trail, "rgba(120,120,120,0.35)", { width: 18, opacity: 1 });
				group.append(trail);
			}
			trail.setAttribute("d", points.map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" "));
			return;
		}
		if (tool === "pen") {
			let path = group.firstChild;
			if (!path) {
				path = inkPathEl("person", { pen: "marker" });
				group.append(path);
			}
			path.setAttribute("d", outlineOf(points, { pen: "marker" }, { last: false, pressure: drawing.pressure }));
			return;
		}
		if (tool === "arrow" || tool === "box") drawShape(group, shapeOf(tool, [first, last], drawing.seed, drawing.square), "person");
	};

	capture.addEventListener("pointermove", (event) => {
		const drawing = state.drawing;
		if (!drawing) {
			if (activeTool() === "text") showHover({ x: event.clientX, y: event.clientY });
			return;
		}
		// Another pointer on the screen meanwhile isn't drawing this stroke.
		if (event.pointerId !== drawing.pointer) return;
		drawing.square = event.shiftKey;
		const events = event.getCoalescedEvents?.() ?? [event];
		for (const one of events) {
			const point = docPoint(one);
			const last = drawing.points.at(-1);
			if (Math.hypot(point.x - last.x, point.y - last.y) < 1.2) continue;
			drawing.points.push(point);
			if (drawing.tool === "eraser") eraseAt(drawing, point);
		}
		drawLive(drawing);
		if (drawing.tool === "arrow") aimLive(drawing.points[0], drawing.points.at(-1));
	});

	// --- Canvases: what's drawn on a <canvas>, in words ---------------------------------------------------------------

	/**
	 * What a page says is in its canvases, when it says: `window.contextpen = { describe(x, y, canvas), locate(id,
	 * canvas), things(canvas) }`, in the canvas's own CSS pixels from its top left. `describe` answers with
	 * { id, name, kind, detail } for what's at a point; `locate` with { x, y, width, height } for a thing by its id;
	 * `things` with the list, for Claude's outline. A 3D scene or a game Claude makes adds it, and marks on it read as
	 * "circled the mesh Chair_Leg_02". Without it, a mark on a canvas says where on the canvas it is.
	 */
	// A three.js scene says what's in it without the page doing anything: its meshes by name, found by a ray. Its
	// canvas is named by as short a selector as names it, as the canvas's film is, so a recording's scene and film
	// are one canvas.
	const threeWatch = createThreeWatch({
		early: window.__contextpenEarly ?? null,
		describe: (element) => {
			const named = describe(element);
			return { ...named, selector: shortSelector(element, named.selector) };
		},
		// A review holds the page and paints a canvas's film into it: a scene drawn again then would cover the film.
		// Where early.js runs, it says so itself.
		held: () => Boolean(review),
	});
	const canvasHook = () => {
		const hook = window.contextpen;
		if (hook && typeof hook === "object") return hook;
		return threeWatch.renderers() ? threeWatch.hook : null;
	};

	/** What shows behind everything: the body's fill, else the root's, else white. */
	const pageBackground = () => {
		for (const element of [document.body, document.documentElement]) {
			const color = element ? getComputedStyle(element).backgroundColor : "";
			if (alphaOf(color) >= 0.5) return color;
		}
		return "#fff";
	};
	/** How opaque a computed colour is, 0 to 1. */
	const alphaOf = (color) => {
		if (!color || color === "transparent") return 0;
		const rgb = /^rgba?\(([^)]*)\)$/.exec(color);
		if (rgb) {
			const parts = rgb[1].split(/[\s,/]+/).filter(Boolean);
			return parts.length > 3 ? parseFloat(parts[3]) * (parts[3].endsWith("%") ? 0.01 : 1) : 1;
		}
		const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
		return slash ? parseFloat(slash[1]) * (slash[2] ? 0.01 : 1) : 1;
	};
	const PAINTS = new Set(["img", "picture", "video", "audio", "svg", "iframe", "object", "embed", "input", "textarea", "select", "button"]);
	/**
	 * Whether an element shows nothing of its own at a point: a block a hero's heading sits in, over a scene, where its
	 * words aren't. A fill, a picture or words there show; so does a scrim, unless it spreads over most of the canvas.
	 */
	const seeThroughAt = (element, client, canvas) => {
		const tag = element.tagName.toLowerCase();
		if (PAINTS.has(tag) || (tag !== "svg" && element.closest("svg"))) return false;
		const style = getComputedStyle(element);
		if (style.visibility === "hidden" || Number(style.opacity) === 0) return true;
		if (alphaOf(style.backgroundColor) >= 0.5 || /url\(/.test(style.backgroundImage)) return false;
		if (style.backgroundImage !== "none") {
			const box = rectOf(element);
			const under = rectOf(canvas);
			if (box.width * box.height < under.width * under.height * 0.6) return false;
		}
		if (style.backdropFilter && style.backdropFilter !== "none") return false;
		for (const node of element.childNodes) {
			if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			for (const box of range.getClientRects()) {
				if (client.x >= box.left - 2 && client.x <= box.right + 2 && client.y >= box.top - 2 && client.y <= box.bottom + 2) return false;
			}
		}
		return true;
	};

	/**
	 * The page's canvases at a point, the top one first, when what's over them shows nothing of its own there: a scene
	 * behind a hero's heading counts, and so does one the page made deaf to the pointer. Empty when something else
	 * shows there (the heading's own words), or a surface (the viewer's frame) reads it its own way.
	 */
	const canvasesAt = (client) => {
		const there = [...document.querySelectorAll("canvas")].filter(
			(canvas) => !isOurs(canvas) && !state.surfaces.some(({ element }) => element.contains(canvas)) && holds(rectOf(canvas), client) && isVisible(canvas)
		);
		if (!there.length) return [];
		// Reachable for a moment, so the browser says where each is in what's stacked there.
		const deaf = there
			.filter((canvas) => getComputedStyle(canvas).pointerEvents === "none")
			.map((canvas) => [canvas, canvas.style.getPropertyValue("pointer-events"), canvas.style.getPropertyPriority("pointer-events")]);
		for (const [canvas] of deaf) canvas.style.setProperty("pointer-events", "auto", "important");
		let stack = [];
		try {
			stack = document.elementsFromPoint(client.x, client.y);
		} finally {
			for (const [canvas, value, priority] of deaf) {
				if (value) canvas.style.setProperty("pointer-events", value, priority);
				else canvas.style.removeProperty("pointer-events");
			}
		}
		const found = [];
		for (const element of stack) {
			if (isOurs(element) || element === document.documentElement || element === document.body) continue;
			if (element instanceof HTMLCanvasElement && there.includes(element)) found.push(element);
			else if (!seeThroughAt(element, client, found[0] ?? there[0])) break;
		}
		return found;
	};

	const canvasName = (canvas) => {
		const label = canvas.getAttribute("aria-label") || canvas.title || canvas.id;
		return label ? `the canvas "${clean(label, 60)}"` : "the canvas";
	};

	/** A thing as the page's hook names it, tidied; null when the hook has nothing there or fails. */
	const thingOf = (found) =>
		found && (found.id !== undefined || found.name)
			? {
					id: clean(String(found.id ?? found.name), 80),
					name: clean(String(found.name ?? found.id), 80),
					kind: found.kind ? clean(String(found.kind), 30) : "",
					detail: found.detail ? clean(String(found.detail), 240) : "",
				}
			: null;

	/** What the page's hook says is at a point of a canvas; `budget` is what the stroke's points share (see readCanvas). */
	const thingAt = (canvas, x, y, budget) => {
		try {
			return thingOf(canvasHook()?.describe?.(x, y, canvas, budget));
		} catch {
			return null;
		}
	};

	const thingWords = (thing) => ({
		human: `${thing.kind ? `the ${thing.kind} ` : ""}${thing.name}`,
		context: `${thing.kind ? `the ${thing.kind} ` : ""}${thing.name}${thing.detail ? ` (${thing.detail})` : ""} [thing:${thing.id}]`,
	});

	const percentOf = (value) => `${Math.round(value * 100)}%`;

	/**
	 * A stroke on a canvas: what the page says is under it (sampled across what it goes round, most covered first),
	 * else where on the canvas it is. A picture of the canvas with the stroke on it is kept for Claude to look at.
	 */
	const readCanvas = (tool, points) => {
		const client = points.map((point) => ({ x: point.x - scrollX, y: point.y - scrollY }));
		const stacked = canvasesAt(tool === "arrow" ? client.at(-1) : centerOf(strokeBox(client)));
		const canvas = stacked[0];
		if (!canvas) return null;
		const rect = rectOf(canvas);
		if (!rect.width || !rect.height) return null;
		// The canvases under it that fill the same box: seen through it, they're part of what was marked.
		const layers = stacked.filter((one) => {
			const box = rectOf(one);
			return Math.abs(box.x - rect.x) < 3 && Math.abs(box.y - rect.y) < 3 && Math.abs(box.width - rect.width) < 3 && Math.abs(box.height - rect.height) < 3;
		});
		// One budget of triangles for the whole stroke, shared by every point it's read at and every canvas under it: a
		// loop over a heavy three.js scene tests its meshes exactly where the budget reaches, and by their boxes after.
		const budget = threeWatch.budget?.() ?? { triangles: 200_000 };
		/** What the page says is at a point of the top canvas: in it, or in one seen through it. */
		const thingThrough = (x, y) => {
			for (const layer of layers) {
				const thing = thingAt(layer, x, y, budget);
				if (thing) return thing;
			}
			return null;
		};
		const local = client.map((point) => ({ x: point.x - rect.x, y: point.y - rect.y }));
		const shape = tool === "pen" ? classifyStroke(client) : tool;
		const verb = tool === "pen" ? markVerb(shape, client) : ({ arrow: "pointed at", box: "boxed", note: "noted on" }[tool] ?? "marked");
		const pointed = tool === "arrow" || tool === "note" || shape === "tap" || (shape === "line" && !isFlat(client));
		const end = local.at(-1);
		const box = tool === "box" ? strokeBox([local[0], end]) : strokeBox(local);
		const clampUnit = (value) => Math.min(Math.max(value, 0), 1);
		// Where on the canvas, cut to the canvas: a stroke that runs past its edge reads as far as the edge.
		const from = { x: clampUnit(box.x / rect.width), y: clampUnit(box.y / rect.height) };
		const region = pointed
			? { x: clampUnit(end.x / rect.width - 0.04), y: clampUnit(end.y / rect.height - 0.04), width: 0.08, height: 0.08 }
			: {
					...from,
					width: clampUnit((box.x + box.width) / rect.width) - from.x,
					height: clampUnit((box.y + box.height) / rect.height) - from.y,
				};
		let things = [];
		if (canvasHook()?.describe) {
			if (pointed) things = [thingThrough(end.x, end.y)].filter(Boolean);
			else {
				const counts = new Map();
				const steps = 7;
				for (let i = 0; i < steps; i += 1) {
					for (let j = 0; j < steps; j += 1) {
						const at = { x: box.x + (box.width * (i + 0.5)) / steps, y: box.y + (box.height * (j + 0.5)) / steps };
						if (shape === "loop" && !insidePolygon(at, local)) continue;
						const thing = thingThrough(at.x, at.y);
						if (thing) counts.set(thing.id, { thing, hits: (counts.get(thing.id)?.hits ?? 0) + 1 });
					}
				}
				things = [...counts.values()]
					.sort((a, b) => b.hits - a.hits)
					.slice(0, 4)
					.map(({ thing }) => thing);
			}
		}
		const name = canvasName(canvas);
		const where = regionWords(region).replace(/the frame$/, name);
		const beneath = layers.length > 1 ? `, with ${layers.length === 2 ? "a canvas" : `${layers.length - 1} canvases`} under it showing through` : "";
		const spot = `x ${percentOf(region.x)}–${percentOf(region.x + region.width)}, y ${percentOf(region.y)}–${percentOf(region.y + region.height)} of ${name}${beneath}`;
		const named = things.map(thingWords);
		const place = describe(canvas);
		const size = { width: rect.width, height: rect.height };
		return {
			kind: shape,
			reading: named.length ? `${verb} ${named.map((one) => one.human).join(", ")} in ${name}` : `${verb} ${where}`,
			context: named.length ? `${verb} ${named.map((one) => one.context).join("; ")} in ${name} (${spot})` : `${verb} ${where} (${spot})`,
			targets: [{ selector: place.selector, ref: place.ref, region, ...(things.length ? { things: things.map((one) => one.id) } : {}) }],
			anchor: canvas,
			// While a recording is reviewed, its film of this canvas gives a strip of frames round the moment instead.
			afterMark: (mark) => review?.stripFor?.(layers, mark, { tool, local, size }) ?? snapCanvas(layers, mark, { tool, local }, size),
		};
	};

	/**
	 * A canvas's WebGL context, where it has one: of the kind the page made, or the one three.js made for its scene.
	 * Asking never makes one: a canvas of another kind, or none yet, is left as it is.
	 */
	const glOf = (canvas) => {
		try {
			const kind = contextOf(canvas);
			if (kind) return /webgl/.test(kind) ? canvas.getContext(kind) : null;
			return threeWatch.hookFor?.(canvas) ? (canvas.getContext("webgl2") ?? canvas.getContext("webgl")) : null;
		} catch {
			// Its drawing was handed to a worker.
			return null;
		}
	};

	/**
	 * What a canvas shows now, to copy into a picture `width` by `height`. A three.js scene is drawn again first, in the
	 * same moment, since one that draws only when something changes has been cleared since it last showed. A WebGL
	 * canvas that keeps nothing between frames is copied at once, and is null when there's nothing in it to copy (it
	 * was cleared once shown). Any other canvas is itself.
	 */
	const layerPicture = (layer, width, height) => {
		threeWatch.rerender?.(layer);
		const gl = glOf(layer);
		if (!gl || gl.getContextAttributes?.()?.preserveDrawingBuffer) return layer;
		if (gl.isContextLost?.()) return null;
		const copy = document.createElement("canvas");
		copy.width = width;
		copy.height = height;
		const context = copy.getContext("2d", { willReadFrequently: true });
		context.drawImage(layer, 0, 0, width, height);
		const { data } = context.getImageData(0, 0, width, height);
		for (let index = 3; index < data.length; index += 4) if (data[index]) return copy;
		return null;
	};

	/**
	 * The canvas as it looks (with those under it that show through, drawn first), the stroke on it, saved by the hub
	 * for when Claude needs to look. Taken in the next frame, right after the page draws, so a WebGL canvas still has
	 * its picture; one that has none to give (see layerPicture) is left out, and when none of them has one there's no
	 * picture: Claude isn't shown a blank box as the canvas. The mark has its words either way.
	 */
	const snapCanvas = (layers, mark, { tool, local }, size) =>
		new Promise((done) =>
			ownFrame(() => {
				try {
					const [canvas] = layers;
					const scale = Math.min(1, 960 / Math.max(1, canvas.width));
					const out = document.createElement("canvas");
					out.width = Math.max(1, Math.round(canvas.width * scale));
					out.height = Math.max(1, Math.round(canvas.height * scale));
					// Each read in the same moment as it's drawn again, the bottom one first.
					const pictures = [...layers]
						.reverse()
						.map((layer) => layerPicture(layer, out.width, out.height))
						.filter(Boolean);
					if (pictures.length) {
						const context = out.getContext("2d");
						context.fillStyle = pageBackground();
						context.fillRect(0, 0, out.width, out.height);
						for (const picture of pictures) context.drawImage(picture, 0, 0, out.width, out.height);
						strokeOnto(context, out, { tool, local }, out.width / size.width, out.height / size.height);
						post("/api/frames", { mark: mark.id, image: out.toDataURL("image/jpeg", 0.86) });
					}
				} catch {
					// A canvas drawn from another site can't be read back: the mark keeps its words.
				}
				done();
			})
		);

	/** The person's stroke drawn over a picture of what it marked: a box as a box, an arrow with its head, a line as drawn. */
	const strokeOnto = (context, out, { tool, local }, sx, sy) => {
		context.strokeStyle = COLORS.person;
		context.lineWidth = Math.max(3, out.width / 240);
		context.lineCap = "round";
		context.lineJoin = "round";
		context.beginPath();
		const at = (point) => ({ x: point.x * sx, y: point.y * sy });
		if (tool === "box") {
			const a = at(local[0]);
			const b = at(local.at(-1));
			context.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
		} else if (tool === "arrow") {
			const a = at(local[0]);
			const b = at(local.at(-1));
			const angle = Math.atan2(b.y - a.y, b.x - a.x);
			const head = Math.max(14, out.width / 40);
			context.moveTo(a.x, a.y);
			context.lineTo(b.x, b.y);
			for (const side of [-1, 1]) {
				context.moveTo(b.x, b.y);
				context.lineTo(b.x - head * Math.cos(angle + side * 0.45), b.y - head * Math.sin(angle + side * 0.45));
			}
		} else {
			local.forEach((point, index) => {
				const { x, y } = at(point);
				if (index) context.lineTo(x, y);
				else context.moveTo(x, y);
			});
			// A loop as an outline round what it marked (a box's corners, from a scribble's bounds).
			if (tool === "loop") context.closePath();
		}
		context.stroke();
	};

	/** Where a picture's own pixels show in its box, by its object-fit and object-position. */
	const fittedIn = (natural, box, style) => {
		const fit = style.objectFit || "fill";
		let { width, height } = box;
		if (fit !== "fill" && natural.width && natural.height) {
			const contain = Math.min(box.width / natural.width, box.height / natural.height);
			const scale = fit === "contain" ? contain : fit === "cover" ? Math.max(box.width / natural.width, box.height / natural.height) : fit === "none" ? 1 : Math.min(1, contain);
			width = natural.width * scale;
			height = natural.height * scale;
		}
		const [across = "50%", down = "50%"] = (style.objectPosition || "50% 50%").split(/\s+/);
		const offset = (value, room) => (value.endsWith("%") ? (parseFloat(value) / 100) * room : parseFloat(value) || 0);
		return { x: box.x + offset(across, box.width - width), y: box.y + offset(down, box.height - height), width, height };
	};

	/**
	 * A picture as something to draw from, with where its pixels go in its box (as the page shows it): an image or a
	 * video itself, or an SVG drawing made into an image of its own. Null while there's nothing to draw yet.
	 */
	const pictureSource = async (picture, size) => {
		if (picture instanceof HTMLImageElement || picture instanceof HTMLVideoElement) {
			const video = picture instanceof HTMLVideoElement;
			const natural = video ? { width: picture.videoWidth, height: picture.videoHeight } : { width: picture.naturalWidth, height: picture.naturalHeight };
			if (!natural.width || (video ? picture.readyState < 2 : !picture.complete)) return null;
			// Its pixels go in its content box, inside its border and padding.
			const style = getComputedStyle(picture);
			const left = parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
			const top = parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
			const content = {
				x: left,
				y: top,
				width: size.width - left - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
				height: size.height - top - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom),
			};
			return { source: picture, content, drawn: fittedIn(natural, content, style) };
		}
		if (picture instanceof SVGSVGElement) {
			const copy = picture.cloneNode(true);
			copy.setAttribute("width", String(size.width));
			copy.setAttribute("height", String(size.height));
			const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: "image/svg+xml" }));
			try {
				const image = new Image();
				image.src = url;
				await image.decode();
				const whole = { x: 0, y: 0, ...size };
				return { source: image, content: whole, drawn: whole };
			} finally {
				URL.revokeObjectURL(url);
			}
		}
		return null;
	};

	/**
	 * A picture on the page as it shows, with the person's stroke on it, kept by the hub for when Claude needs to look
	 * (see snapCanvas). One the page can't read back (an image from another site) isn't kept: the mark has its words.
	 */
	const snapPicture = async (picture, mark, { tool, local }, size) => {
		try {
			const found = await pictureSource(picture, size);
			if (!found) return;
			const scale = Math.min(960 / Math.max(1, size.width), Math.max(1, Math.min(2, devicePixelRatio || 1)));
			const out = document.createElement("canvas");
			out.width = Math.max(1, Math.round(size.width * scale));
			out.height = Math.max(1, Math.round(size.height * scale));
			const context = out.getContext("2d");
			context.fillStyle = pageBackground();
			context.fillRect(0, 0, out.width, out.height);
			const { source, content, drawn } = found;
			context.save();
			context.beginPath();
			context.rect(content.x * scale, content.y * scale, content.width * scale, content.height * scale);
			context.clip();
			context.drawImage(source, drawn.x * scale, drawn.y * scale, drawn.width * scale, drawn.height * scale);
			context.restore();
			strokeOnto(context, out, { tool, local }, scale, scale);
			await post("/api/frames", { mark: mark.id, image: out.toDataURL("image/jpeg", 0.86) });
		} catch {
			// Drawn from another site, or an SVG this browser won't draw: the mark keeps its words.
		}
	};

	/** Claude pointing at a thing in a canvas by the id the page gave it, wherever it is now. */
	const thingTarget = (id) => {
		const hook = canvasHook();
		if (!hook?.locate) return { ok: false, error: "This page doesn't say what's in its canvas. Point at a part of it with css:<selector> and a region." };
		for (const canvas of document.querySelectorAll("canvas")) {
			if (isOurs(canvas)) continue;
			const rect = rectOf(canvas);
			if (rect.width < 4 || rect.height < 4 || state.surfaces.some(({ element }) => element.contains(canvas))) continue;
			// A box in the canvas's own pixels, cut to the canvas: anything else (no numbers, a promise, a box the
			// size of a city) isn't a place to draw.
			const where = () => {
				try {
					const box = hook.locate(id, canvas);
					const numbers = box && ["x", "y", "width", "height"].every((key) => Number.isFinite(box[key]));
					if (!numbers || box.width <= 0 || box.height <= 0) return null;
					const { width, height } = rectOf(canvas);
					const x = Math.min(Math.max(box.x, 0), width);
					const y = Math.min(Math.max(box.y, 0), height);
					const cut = { x, y, width: Math.min(box.x + box.width, width) - x, height: Math.min(box.y + box.height, height) - y };
					return cut.width > 0 && cut.height > 0 ? cut : null;
				} catch {
					return null;
				}
			};
			const first = where();
			if (!first) continue;
			let named = null;
			try {
				named = thingOf([...(hook.things?.(canvas) ?? [])].find((one) => String(one.id ?? one.name) === id));
			} catch {
				named = null;
			}
			const words = thingWords(named ?? { id, name: id, kind: "", detail: "" });
			return {
				ok: true,
				element: canvas,
				key: `thing:${id}`,
				rects: () => {
					const box = where() ?? first;
					const rect = rectOf(canvas);
					return [{ x: rect.x + box.x, y: rect.y + box.y, width: box.width, height: box.height }];
				},
				description: { human: `${words.human} in ${canvasName(canvas)}`, context: `${words.context} in ${canvasName(canvas)}` },
				stored: { thing: id },
			};
		}
		return { ok: false, error: `Nothing called ${id} in the canvas now. The outline lists what's there.` };
	};

	/** The page's canvases for Claude's outline: each with what its page says is in it. */
	const canvasOutline = () => {
		const lines = [];
		const hook = canvasHook();
		// A hook that answers the same for every canvas (it ignores which): its things are listed once.
		const listed = new Set();
		for (const canvas of document.querySelectorAll("canvas")) {
			if (isOurs(canvas) || rectOf(canvas).width < 40 || state.surfaces.some(({ element }) => element.contains(canvas))) continue;
			const { ref, selector } = describe(canvas);
			lines.push(`[${ref}] ${canvasName(canvas)} (${Math.round(rectOf(canvas).width)}×${Math.round(rectOf(canvas).height)}, css:${selector})`);
			let things = [];
			try {
				things = [...(hook?.things?.(canvas) ?? [])].map(thingOf).filter(Boolean);
			} catch {
				things = [];
			}
			const signature = things.map((thing) => thing.id).join("|");
			if (things.length && listed.has(signature)) lines.push("  - the same things as the canvas above");
			else if (things.length) {
				listed.add(signature);
				for (const thing of things.slice(0, 80)) lines.push(`  - [thing:${thing.id}] ${thing.kind ? `${thing.kind} ` : ""}${thing.name}${thing.detail ? ` — ${thing.detail}` : ""}`);
				if (things.length > 80) lines.push(`  - (+${things.length - 80} more, not listed)`);
			}
			else lines.push(`  - the page doesn't name what's in it: point at a part with css:${selector} and --region x,y,w,h`);
		}
		return lines;
	};

	/**
	 * A stroke read into words: by the surface it's on (a video's frame), else by the page, else by a canvas. The
	 * page's words come first, and things drawn round whole: a canvas behind them (a hero's scene, a background)
	 * reads a mark only where the page names nothing, an empty part of a hero or a gap between words. Null when a
	 * surface made it its own way.
	 */
	const readFor = (tool, points) => {
		for (const { element, handler } of state.surfaces) {
			const rect = rectOf(element);
			const middle = centerOf(strokeBox(points.map((point) => ({ x: point.x - scrollX, y: point.y - scrollY }))));
			if (holds(rect, middle) && handler.readStroke) {
				// A surface answers with the mark, with false when it made the mark its own way, or null to pass.
				const found = handler.readStroke({ tool, points, element });
				if (found === false) return null;
				if (found) return found;
			}
		}
		const page = readStroke(tool, points);
		if (page.words) return page;
		return readCanvas(tool, points) ?? page;
	};

	const finishStroke = (drawing) => {
		const { tool, group } = drawing;
		let points = tool === "pen" ? simplify(drawing.points, 0.35) : drawing.points;
		group.remove();
		const first = points[0];
		const last = points.at(-1);
		const moved = Math.hypot(last.x - first.x, last.y - first.y);
		if (tool !== "pen" && moved < 8) return null;
		// A box or an arrow is read as the shape it became (a square, with Shift).
		if (tool === "box" || tool === "arrow") points = shapePoints(shapeOf(tool, points, drawing.seed, drawing.square));
		const found = readFor(tool, points);
		return found ? { found, points } : null;
	};

	/** A finished stroke as pieces of ink: the person's own line for the pen, the drawn shape for an arrow or a box. */
	const shapePieces = (tool, points, seed, pressure) => {
		if (tool === "arrow") return arrowAlong(points[0], points.at(-1), seed).pieces;
		if (tool === "box") return inkStroke("box", strokeBox([points[0], points.at(-1)]), viewBounds(), seed).pieces;
		return [{ points, raw: true, pressure }];
	};

	const finishErase = (drawing) => {
		const trail = drawing.group;
		trail.style.transition = "opacity 220ms ease";
		trail.style.opacity = "0";
		setTimeout(() => trail.remove(), 240);
		if (drawing.erased.size) eraseMarks([...drawing.erased]);
	};

	const endStroke = () => {
		const drawing = state.drawing;
		state.drawing = null;
		if (!drawing) return;
		if (drawing.tool === "arrow") endAim();
		if (drawing.tool === "eraser") {
			finishErase(drawing);
			return;
		}
		if (drawing.tool === "text") {
			drawing.group.remove();
			if (!state.locked && !state.holding) setTool("pointer");
			hover.style.display = "none";
			startText(drawing.points[0]);
			return;
		}
		const read = finishStroke(drawing);
		if (!state.locked && !state.holding) setTool("pointer");
		if (!read) return;
		const { found, points } = read;
		const isShape = drawing.tool === "box" || drawing.tool === "arrow";
		const shape = isShape ? shapeOf(drawing.tool, points, drawing.seed) : null;
		const mark = addPersonMark(found, { tool: drawing.tool, points, pieces: isShape ? [] : shapePieces(drawing.tool, points, drawing.seed, drawing.pressure), shape });
		afterSent(mark, found.afterMark);
		const entry = state.marks.get(mark.id);
		if (!entry) return;
		// A box or an arrow stays picked up, ready to adjust, as in Excalidraw.
		if (isShape) pick(mark.id);
		// A caret by the mark, ready for a note, saying what the mark reads as: typing writes it there; drawing on or
		// clicking away leaves none. A tool's letter typed into it first may be the next tool (see armTentative).
		editNote(mark.id, { focusLater: state.holding, fresh: true });
	};

	// --- Picking a box or an arrow up: move it by its edge, resize it by its handles -------------------------------

	let picked = null;
	const CORNERS = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
	const CURSORS = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize" };

	/** A shape where it is on the page now: as drawn, moved with what it was drawn on. */
	const shapeNow = (entry) => movedShape(entry.mark.stroke.shape, entry.shift ?? { x: 0, y: 0 });

	const placeHandles = () => {
		if (!picked) return;
		const entry = state.marks.get(picked.id);
		if (!entry) {
			unpick();
			return;
		}
		const shape = shapeNow(entry);
		// A handle shows with its mark, and only where the box the mark's ink is cut to shows (see clipInk).
		const cut = entry.cutDoc;
		for (const handle of picked.handles) {
			const role = handle.dataset.role;
			const at = shape.type === "box" ? { x: shape.x + shape.width * CORNERS[role][0], y: shape.y + shape.height * CORNERS[role][1] } : shape[role];
			handle.style.left = `${at.x}px`;
			handle.style.top = `${at.y}px`;
			const outside = Boolean(cut) && (at.x < cut.left || at.x > cut.right || at.y < cut.top || at.y > cut.bottom);
			handle.style.visibility = isShown(entry) && !outside ? "" : "hidden";
		}
	};

	/** Shows a shape's handles: eight round a box, one at each end of an arrow. */
	const pick = (id) => {
		unpick();
		const entry = state.marks.get(id);
		if (!entry?.mark.stroke?.shape || entry.mark.author !== "person") return;
		const isBox = entry.mark.stroke.shape.type === "box";
		const handles = (isBox ? Object.keys(CORNERS) : ["from", "to"]).map((role) => {
			const handle = document.createElement("div");
			handle.className = `handle ${isBox ? "box" : "end"}`;
			handle.dataset.role = role;
			handle.style.cursor = CURSORS[role] ?? "grab";
			handle.addEventListener("pointerdown", (event) => startShapeDrag(event, id, role));
			handleLayer.append(handle);
			return handle;
		});
		picked = { id, handles };
		placeHandles();
	};

	const unpick = () => {
		if (!picked) return;
		for (const handle of picked.handles) handle.remove();
		picked = null;
	};

	/** A shape after a drag: an end or a side moved, or the whole of it. Shift keeps a box's proportions and snaps an arrow to 15°; Alt resizes a box about its middle. */
	const reshape = (shape, role, dx, dy, { keep = false, centered = false } = {}) => {
		if (role === "move") return movedShape(shape, { x: dx, y: dy });
		if (shape.type === "arrow") {
			const other = shape[role === "from" ? "to" : "from"];
			let end = { x: shape[role].x + dx, y: shape[role].y + dy };
			if (keep) {
				const step = Math.PI / 12;
				const angle = Math.round(Math.atan2(end.y - other.y, end.x - other.x) / step) * step;
				const length = Math.hypot(end.x - other.x, end.y - other.y);
				end = { x: other.x + Math.cos(angle) * length, y: other.y + Math.sin(angle) * length };
			}
			return { ...shape, [role]: end };
		}
		let left = shape.x;
		let top = shape.y;
		let right = shape.x + shape.width;
		let bottom = shape.y + shape.height;
		if (role.includes("w")) left += dx;
		if (role.includes("e")) right += dx;
		if (role.includes("n")) top += dy;
		if (role.includes("s")) bottom += dy;
		if (centered) {
			if (role.includes("w")) right -= dx;
			if (role.includes("e")) left -= dx;
			if (role.includes("n")) bottom -= dy;
			if (role.includes("s")) top -= dy;
		}
		if (keep && role.length === 2 && shape.height > 0) {
			// The corner across stays put; the box grows as one.
			const ratio = shape.width / shape.height;
			const fixed = { x: role.includes("w") ? right : left, y: role.includes("n") ? bottom : top };
			let width = (role.includes("w") ? left : right) - fixed.x;
			let height = (role.includes("n") ? top : bottom) - fixed.y;
			if (Math.abs(width) / ratio > Math.abs(height)) height = Math.sign(height || 1) * (Math.abs(width) / ratio);
			else width = Math.sign(width || 1) * Math.abs(height) * ratio;
			if (role.includes("w")) left = fixed.x + width;
			else right = fixed.x + width;
			if (role.includes("n")) top = fixed.y + height;
			else bottom = fixed.y + height;
		}
		return {
			type: "box",
			x: Math.min(left, right),
			y: Math.min(top, bottom),
			width: Math.max(8, Math.abs(right - left)),
			height: Math.max(8, Math.abs(bottom - top)),
		};
	};

	/** Drags a picked shape's handle, or its edge to move it; on letting go, the shape is read again. */
	const startShapeDrag = (event, id, role) => {
		if (event.button !== 0 || (role === "move" && activeTool() !== "pointer")) return;
		const entry = state.marks.get(id);
		if (!entry?.mark.stroke?.shape || entry.mark.author !== "person") return;
		event.preventDefault();
		event.stopPropagation();
		closeEditor(true);
		hideReading();
		if (picked?.id !== id) pick(id);
		// The window follows the drag: the edge it started on is drawn again as the shape moves.
		const pointer = event.pointerId;
		const before = structuredClone(entry.mark);
		const start = { x: event.clientX, y: event.clientY, shape: structuredClone(entry.mark.stroke.shape), text: entry.mark.stroke.text ? { ...entry.mark.stroke.text } : null };
		let delta = null;
		const move = (moveEvent) => {
			if (moveEvent.pointerId !== pointer) return;
			moveEvent.preventDefault();
			const dx = moveEvent.clientX - start.x;
			const dy = moveEvent.clientY - start.y;
			if (!delta && Math.hypot(dx, dy) < 2) return;
			delta = { x: dx, y: dy };
			entry.mark.stroke.shape = reshape(start.shape, role, dx, dy, { keep: moveEvent.shiftKey, centered: moveEvent.altKey });
			// Moved whole, its note goes with it.
			if (role === "move" && start.text) entry.mark.stroke.text = { x: start.text.x + dx, y: start.text.y + dy };
			const corner = shapePoints(entry.mark.stroke.shape)[0];
			entry.mark.stroke.badge = { x: corner.x - 10, y: corner.y - 10 };
			entry.hits = drawShape(entry.group, entry.mark.stroke.shape, "person", id);
			placeFreehand(entry);
			placeHandles();
			// An arrow's end, moved: what it will point at is outlined as it goes.
			if (role === "from" || role === "to") {
				const now = shapeNow(entry);
				if (role === "to") aimLive(now.from, now.to);
				else aimLive(now.to, now.from, { reach: AIM_BACK, round: [] });
			}
		};
		const up = (upEvent) => {
			if (upEvent.pointerId !== pointer) return;
			removeEventListener("pointermove", move, true);
			removeEventListener("pointerup", up, true);
			removeEventListener("pointercancel", up, true);
			if (role === "from" || role === "to") endAim();
			if (delta) commitShape(entry, before);
		};
		addEventListener("pointermove", move, true);
		addEventListener("pointerup", up, true);
		addEventListener("pointercancel", up, true);
	};

	/**
	 * A shape the person moved or resized, read again: what it boxes or points at now, kept against what it's
	 * now drawn on. New words go to Claude again; ⌘Z puts the shape back.
	 */
	const commitShape = (entry, before) => {
		const { mark } = entry;
		const shift = entry.shift ?? { x: 0, y: 0 };
		const now = shapeNow(entry);
		const tool = now.type === "box" ? "box" : "arrow";
		const points = shapePoints(now);
		const found = readFor(tool, points);
		if (!found) {
			restoreMark(entry, before);
			return;
		}
		const anchorBox = found.anchor ? toDoc(rectOf(found.anchor)) : null;
		mark.stroke = {
			...mark.stroke,
			shape: roundShape(now),
			badge: { x: points[0].x - 10, y: points[0].y - 10 },
			anchor: anchorBox ? { selector: selectorOf(found.anchor), ...anchorBox } : null,
			text: mark.stroke.text ? { x: mark.stroke.text.x + shift.x, y: mark.stroke.text.y + shift.y } : null,
		};
		entry.anchorEl = anchorBox ? found.anchor : null;
		entry.madeOn = saidBy([entry.anchorEl]);
		entry.shift = { x: 0, y: 0 };
		const changed = found.context !== mark.context;
		Object.assign(mark, {
			reading: found.reading,
			context: found.context,
			targets: found.targets.map(keptTarget),
			time: found.time,
			region: found.region,
			covers: found.covers,
			// Moved onto a thing of the page showing: it's this page's mark now.
			...(mark.recording ? {} : madeHere()),
		});
		entry.hits = drawShape(entry.group, mark.stroke.shape, "person", mark.id);
		entry.pinned = isPinned(anchorOf(entry));
		placeFreehand(entry);
		placeHandles();
		entry.badge.title = awayTitle(entry, `${mark.reading}${mark.note ? ` — "${mark.note}"` : ""}`);
		if (changed) {
			mark.status = "pending";
			entry.badge.classList.remove("sent");
		}
		sendMark(mark, changed ? { resend: true } : {});
		afterSent(mark, found.afterMark);
		remember({ type: "edited", before });
		refreshTray();
		showReading(entry);
		hideReading({ soon: true, after: 3000 });
	};

	/** A shape's mark as it was: its geometry, its words and where it's kept. */
	const restoreMark = (entry, before) => {
		const changed = entry.mark.context !== before.context;
		entry.mark = structuredClone(before);
		entry.anchorEl = null;
		entry.madeOn = [];
		entry.hits = drawShape(entry.group, entry.mark.stroke.shape, "person", entry.mark.id);
		placeFreehand(entry);
		placeHandles();
		if (changed) sendMark(entry.mark, { resend: true });
		refreshTray();
	};

	// Only the pointer drawing the stroke ends it, or calls it off.
	const ownPointer = (event) => !state.drawing || event.pointerId === state.drawing.pointer;
	capture.addEventListener("pointerup", (event) => {
		if (ownPointer(event)) endStroke();
	});
	capture.addEventListener("pointercancel", (event) => {
		if (ownPointer(event)) cancelStroke();
	});

	/** The dashed outline round what a stroke will name; none for nothing. */
	const outlineElement = (element) => {
		if (!element) {
			hover.style.display = "none";
			return;
		}
		const rect = rectOf(element);
		Object.assign(hover.style, {
			display: "block",
			left: `${rect.x - 3}px`,
			top: `${rect.y - 3}px`,
			width: `${rect.width + 6}px`,
			height: `${rect.height + 6}px`,
		});
	};
	const showHover = (point) => outlineElement(meant(topElementAt(point)));

	/**
	 * While an arrow is drawn, or an end of one dragged, what its moving end will name is outlined, as it will be read
	 * (see aimedAt): `from` is the other end, so the way it points is known, and `aim` how far that end looks (a
	 * tail's, see AIM_BACK). Once a frame at most.
	 */
	let aimFrame = 0;
	const aimLive = (from, to, aim = {}) => {
		cancelOwnFrame(aimFrame);
		aimFrame = ownFrame(() => {
			aimFrame = 0;
			const end = { x: to.x - scrollX, y: to.y - scrollY };
			const length = Math.hypot(to.x - from.x, to.y - from.y);
			// Too short to be an arrow yet: it would make no mark.
			outlineElement(length >= 8 ? aimedAt(end, { x: (to.x - from.x) / length, y: (to.y - from.y) / length }, aim) : null);
		});
	};
	const endAim = () => {
		cancelOwnFrame(aimFrame);
		aimFrame = 0;
		hover.style.display = "none";
	};

	const isTyping = (event) => {
		const path = event.composedPath();
		return path.some(
			(node) => node instanceof HTMLElement && (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName))
		);
	};

	/** Roles that take what's typed for themselves: a field, and a list, a menu, a tree or a grid, which find by it. */
	const TYPED_ROLES = new Set([
		"application",
		"combobox",
		"grid",
		"gridcell",
		"listbox",
		"menu",
		"menubar",
		"menuitem",
		"menuitemcheckbox",
		"menuitemradio",
		"option",
		"searchbox",
		"spinbutton",
		"textbox",
		"tree",
		"treegrid",
		"treeitem",
	]);
	const ariaRole = (element) => (element.getAttribute("role") ?? "").trim().split(/\s+/)[0].toLowerCase();
	/** A control worked with Enter, Space or the arrows alone, as a button is: a letter is no use to it. */
	const pressedOnly = (element) => {
		const role = ariaRole(element);
		return role ? /^(button|link|tab|switch|checkbox|radio)$/.test(role) : element.matches("button, a[href], area[href], summary");
	};
	/**
	 * Whether the keyboard is on something of the page's that may take keys itself, so a key is the page's and not a
	 * shortcut of the kit's. The kit can't ask what listens, nor see into a closed shadow root (a key from a field in
	 * one comes as its host's), so it goes by what the key was pressed on. The page's: a custom element, and what the
	 * page put in the tab order (tabindex 0 or more), unless it says it's pressed like a button; a canvas made
	 * focusable at all; a thing with the focus that nothing on it explains, which is a closed shadow root's host; and
	 * anything in a menu, a list box, a tree, a grid or the like. The kit's: the page itself with nothing in focus,
	 * the kit's own controls, a button, a link, a tab, and a part of the page that only takes the focus (tabindex -1:
	 * a heading a router focuses, a skip link's target), where a click anywhere in it leaves the focus.
	 */
	const pageHasKeys = (event) => {
		const path = event.composedPath();
		if (path.some((node) => node === host || isOurs(node))) return false;
		if (path.some((node) => node instanceof Element && TYPED_ROLES.has(ariaRole(node)))) return true;
		const on = path[0];
		if (!(on instanceof Element) || on === document.body || on === document.documentElement) return false;
		if (on.localName.includes("-")) return !pressedOnly(on);
		const order = on.hasAttribute("tabindex") ? Number.parseInt(on.getAttribute("tabindex"), 10) : null;
		if (order !== null && !Number.isNaN(order)) return on.localName === "canvas" || (order >= 0 && !pressedOnly(on));
		// Focused, and neither made to be nor a thing that is by itself (a dialog with nothing in it to focus, a box
		// that scrolls): the focus is in a shadow root of its own that the kit can't see into.
		if (on.getRootNode().activeElement !== on || !(on.tabIndex < 0) || on.localName === "dialog") return false;
		const style = getComputedStyle(on);
		return !/auto|scroll|overlay/.test(`${style.overflowX} ${style.overflowY}`);
	};

	const isUndoKey = (event) => (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z" && !event.shiftKey;
	const isSendKey = (event) => (event.metaKey || event.ctrlKey) && event.key === "Enter";
	/** Keys the note caret by a fresh mark gives way to while it's empty, so they do their own job: undo, play, seek. */
	const PASSING_KEYS = [" ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
	const inEditor = (event) => Boolean(editor) && event.composedPath().includes(editor.element);
	/** Whether Esc has nothing of the kit's to put away: no mark picked up, note, reading, keys, record menu or tool in hand. */
	const nothingToPutAway = () => !picked && !editor && !reading && keysCard.hidden && recordMenu.hidden && state.tool === "pointer" && !state.holding;

	addEventListener(
		"keydown",
		(event) => {
			// A board the hub forgot takes no more marks: the page has all its keys. So has one that took the layer off
			// (see keepLayer), while it's off: X would clear marks nobody can see.
			if (state.forgotten || !host.isConnected) return;
			if (inEditor(event) && isSendKey(event)) {
				// ⌘↵ in a note keeps the words and sends.
				event.preventDefault();
				event.stopPropagation();
				closeEditor(true);
				sendNow();
				return;
			}
			// Esc in the review's comment box with nothing written in it, the kit having nothing of its own to put away:
			// the review's, as below. Its own keys clear words written in it.
			if (event.key === "Escape" && review && event.composedPath()[0] === reviewDraft() && !reviewDraft().value && nothingToPutAway()) {
				event.preventDefault();
				event.stopPropagation();
				if (!review.dismiss?.()) review.close();
				return;
			}
			// A tool's letter in the caret by a mark just drawn: it types, and the tool is in hand too.
			if (inEditor(event) && armTentative(event)) return;
			if (inEditor(event) && !clean(editor.element.textContent, 4) && (isUndoKey(event) || PASSING_KEYS.includes(event.key))) {
				closeEditor(false);
			} else if (isTyping(event)) return;
			// On something of the page's that takes keys (a field in a closed shadow root, a grid, a game's canvas): the
			// page has the key, as it has one typed into a field. X there would clear the person's marks.
			else if (pageHasKeys(event)) return;
			const key = event.key.toLowerCase();
			// A key the page keeps for itself (see claimKeys: F fits the 3D view's model): the page has it, as if the kit
			// weren't there. Esc stays the kit's too.
			if (key !== "escape" && claimed(event)) return;
			if (isSendKey(event)) {
				event.preventDefault();
				sendNow();
				return;
			}
			if ((event.metaKey || event.ctrlKey) && key === "z" && !event.shiftKey) {
				if (history.length) {
					event.preventDefault();
					undo();
				}
				return;
			}
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			// A page that needs its letters (a game, a 3D scene) keeps them: window.contextpen = { keys: false }.
			if (canvasHook()?.keys === false && key !== "escape") return;
			// A key the kit answers is the kit's alone: the page under it doesn't also act on it.
			const handled = () => {
				event.preventDefault();
				event.stopPropagation();
			};
			if (key === "d") {
				handled();
				if (!event.repeat) {
					state.holding = true;
					syncTools();
				}
				return;
			}
			if (KEY_TOOLS[key]) {
				handled();
				if (!event.repeat) setTool(KEY_TOOLS[key]);
				return;
			}
			if (key === "x") {
				handled();
				if (!event.repeat) clearAll();
				return;
			}
			if (key === "h") {
				handled();
				if (!event.repeat) toggleInk();
				return;
			}
			if (key === "f") {
				handled();
				if (!event.repeat) toggleHold();
				return;
			}
			if (event.key === "?" || (event.key === "/" && event.shiftKey)) {
				handled();
				toggleKeys();
				return;
			}
			if ((key === "backspace" || key === "delete") && (reading?.isPicked || picked)) {
				handled();
				const id = reading?.isPicked ? reading.markId : picked.id;
				hideReading();
				unpick();
				removeMark(id);
				return;
			}
			if (key === "escape") {
				// Nothing of the kit's to put away: the review open over the page has this Esc, once the page has had it.
				escapeForReview = review && nothingToPutAway() ? event : null;
				unpick();
				closeEditor(false);
				hideReading();
				toggleKeys(false);
				state.holding = false;
				setTool("pointer");
			}
		},
		true
	);
	/**
	 * An Esc the kit had nothing of its own for, while a recording is reviewed: what's chosen in the review goes first
	 * (the easing card with it), and with nothing chosen it closes. Heard after the page and the kit's own controls, so
	 * one that answers Esc itself (the easing card, a menu of the page's) keeps it.
	 */
	let escapeForReview = null;
	addEventListener("keydown", (event) => {
		if (event !== escapeForReview) return;
		escapeForReview = null;
		if (event.defaultPrevented || !review) return;
		if (!review.dismiss?.()) review.close();
	});
	addEventListener(
		"keyup",
		(event) => {
			// ⌘ held while D comes up: the system sends no D keyup, so ⌘'s own ends the hold.
			if ((event.key.toLowerCase() === "d" || event.key === "Meta") && state.holding) {
				state.holding = false;
				syncTools();
				// The note caret waited for the D to come up, so the key held to draw doesn't type into it.
				if (editor?.focus) {
					const focus = editor.focus;
					editor.focus = null;
					focus();
				}
			}
		},
		true
	);
	addEventListener("blur", () => {
		state.holding = false;
		syncTools();
	});
	// The caret by a fresh mark holds only a tool's letter, and the person presses somewhere else: the letter was the
	// tool. It goes, with no note, and the press draws with the tool (or clicks, with the pointer). First of all, so
	// the caret losing the keyboard doesn't keep the letter as a note.
	addEventListener(
		"pointerdown",
		(event) => {
			const tentative = editor?.tentative;
			if (!tentative || event.composedPath().includes(editor.element) || editor.element.textContent !== tentative.letter) return;
			editor.tentative = null;
			closeEditor(false);
		},
		true
	);
	document.addEventListener("pointerdown", (event) => {
		const path = event.composedPath();
		if (picked && !path.some((node) => node instanceof Element && (node.classList?.contains("handle") || node.classList?.contains("grip")))) unpick();
		if (reading && !path.includes(reading.pill)) hideReading();
		if (!keysCard.hidden && !event.composedPath().some((node) => node === keysCard || node === dock)) toggleKeys(false);
	});

	// --- The tray, the toast, Claude's caption -----------------------------------------------------------------------------

	/** The person's marks Claude doesn't have yet: what Send sends. */
	const isOpenMark = (mark) => mark.author === "person" && mark.status !== "sent" && mark.status !== "resolved";
	/** Those the hub has: one it refused (see sendMark) waits for nothing until it's kept. */
	const waitingMarks = () => [...state.marks.values()].filter((entry) => isOpenMark(entry.mark) && !entry.refused);
	/**
	 * A board a page opened for itself (a page of the person's carrying the kit): its marks never go into Claude's turn
	 * on the page's say, so it has no Send of its own. They go with the next message, or Send in Claude Code.
	 */
	/**
	 * Whether this page has no Send of its own: a board the page opened for itself, or one that shows another site
	 * with its scripts. Its marks go with the person's next message, or when they press Send in Claude Code.
	 */
	const sendsElsewhere = () => state.madeBy === "page" || state.sendWay === "claude";
	/**
	 * Whether Send here is the hub's own button, in a frame over the kit's (see state.sendWay): on any page that isn't
	 * the hub's and has a Send at all, so the kit never sends for itself there, even before the hub has said.
	 */
	const framed = () => !ON_HUB && !sendsElsewhere();
	const PAGE_SEND = "Your marks go with your next message to Claude, or press Send in Claude Code";
	/** A board in no project (opened from the home page with no session, or two) reaches no session until it's given one. */
	const NO_PROJECT = "This board isn't in a project yet: open it from Claude Code, or choose its project on the ContextPen home page";
	/**
	 * Whether loading the page again starts a new board after the hub forgot this one: the demo starts one, and so does
	 * a page that makes its own. A page Claude opened (a file, a site, media) went from the hub with its board.
	 */
	const reloadStartsAnew = () => (location.origin === HUB && location.pathname === "/demo") || (!SCRIPT.searchParams.get("board") && !boardInAddress);
	/** What the dock says, in place of its tools, on a board the hub has forgotten (see boardForgotten). */
	const forgottenWords = () =>
		reloadStartsAnew() ? "This board was forgotten. Reload to start a new one." : "This board was forgotten: ask Claude to open this again to mark it up.";
	const openTray = () => {
		state.trayOpen = true;
		refreshTray();
	};

	/** The tray's list of marks: one element for as long as the page is open (see drawTray). */
	const trayList = document.createElement("ul");
	let trayQueued = false;
	/** The dock's counts and the tray, brought up to date once for any number of changes in a row. */
	const refreshTray = () => {
		if (trayQueued) return;
		trayQueued = true;
		queueMicrotask(() => {
			trayQueued = false;
			drawTray();
		});
	};

	const drawTray = () => {
		const entries = [...state.marks.values()].sort((a, b) => a.mark.n - b.mark.n);
		const all = entries.map((entry) => entry.mark);
		const waitingCount = waitingMarks().length;
		const refusedCount = entries.filter((entry) => entry.refused).length;
		const count = dock.querySelector(".count");
		count.hidden = waitingCount === 0;
		count.textContent = String(waitingCount);
		syncSend();
		tray.classList.toggle("open", state.trayOpen);
		if (!state.trayOpen) return;
		const header = document.createElement("header");
		const title = document.createElement("b");
		title.textContent = "Marks";
		const sub = document.createElement("span");
		const waits = !waitingCount
			? null
			: state.noProject
				? `${waitingCount} waiting. ${NO_PROJECT}`
				: sendsElsewhere()
					? `${waitingCount} waiting: they go with your next message, or press Send in Claude Code`
					: `${waitingCount} waiting: Send${framed() ? "" : " (⌘↵)"}, or they go with your next message`;
		const notKept = refusedCount ? `${refusedCount} not kept by the hub: Retry, or erase ${refusedCount === 1 ? "it" : "them"}` : null;
		const mine = all.filter((mark) => mark.author === "person");
		const theirs = all.length - mine.length;
		// Marks listed, none of them waiting: where the person's are, or that the ones there are Claude's.
		const kept = mine.filter((mark) => !state.marks.get(mark.id)?.refused);
		const resting = kept.length
			? kept.every((mark) => mark.status === "resolved")
				? "Nothing waiting: Claude has resolved your marks"
				: "Nothing waiting: Claude has your marks"
			: theirs && !mine.length
				? "Claude's marks: draw on the page to add yours"
				: "Draw on the page and they show up here";
		sub.textContent = [waits, notKept].filter(Boolean).join(" · ") || resting;
		header.append(title, sub);
		// A row that reads as it did stays the row it was, where it was: a mark's Send may be the hub's frame, which
		// would load again if its row were made anew or moved, and miss a click meanwhile.
		const list = trayList;
		const before = new Map([...list.children].map((row) => [row.dataset.key, row]));
		const rows = [];
		for (const entry of entries) {
			const { mark } = entry;
			// Off this page, on another of the site's (see isElsewhere): listed with where it is.
			const off = entry.elsewhere ? clean(mark.page, 80) : null;
			const key = JSON.stringify([mark.id, mark.n, mark.author, mark.kind === "text", mark.reading, mark.note || mark.ink?.label || "", entry.refused ?? null, mark.status, mark.answer ?? null, isOpenMark(mark), sendsElsewhere(), state.sendWay, off]);
			if (before.has(key)) {
				rows.push(before.get(key));
				before.delete(key);
				continue;
			}
			const row = document.createElement("li");
			row.dataset.key = key;
			const num = document.createElement("span");
			num.className = `num ${mark.author === "claude" ? "claude" : "person"}`;
			num.textContent = String(mark.n);
			const body = document.createElement("div");
			const what = document.createElement("p");
			what.className = "what";
			what.textContent = mark.reading;
			body.append(what);
			const words = mark.kind === "text" ? "" : mark.note || mark.ink?.label;
			if (words) {
				const said = document.createElement("p");
				said.className = "said";
				said.textContent = `"${words}"`;
				body.append(said);
			}
			const where = document.createElement("p");
			where.className = "state";
			const stands =
				mark.author === "claude"
					? "Claude"
					: entry.refused
						? `Not kept: ${entry.refused}`
						: mark.status === "resolved"
							? `Resolved${mark.answer ? ` · Claude: ${mark.answer}` : ""}`
							: mark.status === "sent"
								? "Sent to Claude"
								: "Waiting to go to Claude";
			where.textContent = off ? `${stands} · on another page: ${off}` : stands;
			if (mark.status === "resolved") row.classList.add("resolved");
			if (entry.refused) row.classList.add("refused");
			body.append(where);
			const actions = document.createElement("div");
			actions.className = "acts";
			if (entry.refused) {
				// Not kept: sent to the hub again, or erased.
				const again = document.createElement("button");
				again.className = "go";
				again.type = "button";
				again.textContent = "Retry";
				again.title = "Send this mark to the ContextPen hub again";
				again.addEventListener("click", () => retryMark(mark.id));
				actions.append(again);
			} else if (isOpenMark(mark) && !sendsElsewhere()) {
				actions.append(markSend(mark.id, { className: "go" }));
			}
			const erase = document.createElement("button");
			erase.className = "x";
			erase.type = "button";
			erase.setAttribute("aria-label", "Erase");
			erase.textContent = "×";
			erase.addEventListener("click", () => removeMark(mark.id));
			actions.append(erase);
			row.append(num, body, actions);
			row.addEventListener("click", (event) => {
				if (!event.target.closest?.(".acts")) revealMark(mark.id);
			});
			row.addEventListener("mouseenter", () => state.marks.get(mark.id)?.badge?.classList.add("lit"));
			row.addEventListener("mouseleave", () => state.marks.get(mark.id)?.badge?.classList.remove("lit"));
			rows.push(row);
		}
		for (const gone of before.values()) gone.remove();
		let next = list.firstChild;
		for (const row of rows) {
			if (row === next) next = next.nextSibling;
			else list.insertBefore(row, next);
		}
		const earlier = document.createElement("section");
		earlier.className = "earlier";
		if (state.history > 0 || state.historyOpen) {
			const toggle = document.createElement("button");
			toggle.type = "button";
			toggle.className = "toggle";
			toggle.textContent = `${state.historyOpen ? "▾" : "▸"} Earlier marks (${state.history})`;
			toggle.addEventListener("click", () => {
				state.historyOpen = !state.historyOpen;
				if (state.historyOpen) loadHistory();
				else refreshTray();
			});
			earlier.append(toggle);
			if (state.historyOpen) {
				const past = document.createElement("ul");
				for (const entry of [...state.historyItems].reverse().slice(0, 60)) {
					const row = document.createElement("li");
					row.className = "past";
					const num = document.createElement("span");
					num.className = `num ${entry.author === "claude" ? "claude" : "person"}`;
					num.textContent = String(entry.n ?? "·");
					const body = document.createElement("div");
					const what = document.createElement("p");
					what.className = "what";
					what.textContent = entry.reading;
					body.append(what);
					if (entry.note) {
						const said = document.createElement("p");
						said.className = "said";
						said.textContent = `"${entry.note}"`;
						body.append(said);
					}
					const when = document.createElement("p");
					when.className = "state";
					const fate = entry.clearedBy === "claude" ? "cleared by Claude" : entry.clearedBy === "sent" ? "went to Claude" : "cleared by you";
					when.textContent = `${new Date(entry.clearedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${fate}`;
					body.append(when);
					row.append(num, body);
					past.append(row);
				}
				earlier.append(past, wipeControls());
			}
		}
		// Only what does something here: Copy with marks of the person's to copy, Clear mine and Clear Claude's only
		// when both have marks, Clear all unless Clear resolved is the same, and nothing on an empty list.
		const footer = document.createElement("footer");
		const action = (label, run) => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = label;
			button.addEventListener("click", run);
			footer.append(button);
		};
		if (mine.length) action("Copy as Markdown", () => copyMarkdown());
		const resolvedIds = all.filter((mark) => mark.status === "resolved").map((mark) => mark.id);
		// One erasure for all of them: one clear at the hub, one toast, and one Undo (or ⌘Z) brings them all back.
		if (resolvedIds.length) {
			action(`Clear resolved (${resolvedIds.length})`, () => {
				const n = resolvedIds.length;
				eraseMarks(resolvedIds, { words: `Cleared ${n} resolved mark${n === 1 ? "" : "s"}` });
			});
		}
		if (mine.length && theirs) {
			action("Clear mine", () => clearAll("person"));
			action("Clear Claude's", () => clearAll("claude"));
		}
		if (all.length && resolvedIds.length < all.length) action("Clear all", () => clearAll("all"));
		// A list with no earlier marks, or nothing to do, has no empty strip for them.
		const after = [earlier, footer].filter((part) => part.childElementCount);
		if (list.parentNode !== tray) return void tray.replaceChildren(header, list, ...after);
		// The list stays in place (see its rows above); what's round it is drawn again.
		for (const part of [...tray.children]) if (part !== list) part.remove();
		list.before(header);
		list.after(...after);
	};

	/**
	 * When "Clear history" was pressed: the earlier marks go for good, so it asks first, in its place ("Clear for
	 * good? Yes · No"). The question outlives the tray being drawn again, and goes by itself after a few seconds.
	 */
	let wipeAskedAt = 0;
	const WIPE_ASK_MS = 6000;
	const wipeAsking = () => Date.now() - wipeAskedAt < WIPE_ASK_MS;
	const wipeControls = () => {
		const button = (label, className, run) => {
			const element = document.createElement("button");
			element.type = "button";
			element.className = className;
			element.textContent = label;
			element.addEventListener("click", run);
			return element;
		};
		if (!wipeAsking()) {
			return button("Clear history", "wipe", (event) => {
				wipeAskedAt = Date.now();
				refreshTray();
				// From the keyboard, the focus waits on No: a second Enter doesn't clear by itself.
				if (event.detail === 0) queueMicrotask(() => tray.querySelector(".wipe-ask .no")?.focus());
				setTimeout(() => {
					if (wipeAskedAt && !wipeAsking()) {
						wipeAskedAt = 0;
						refreshTray();
					}
				}, WIPE_ASK_MS + 50);
			});
		}
		const ask = document.createElement("div");
		ask.className = "wipe-ask";
		ask.setAttribute("role", "group");
		ask.setAttribute("aria-label", "Clear the earlier marks for good?");
		const words = document.createElement("span");
		words.textContent = "Clear for good?";
		ask.append(
			words,
			button("Yes", "wipe yes", () => wipeHistory()),
			button("No", "no", () => {
				wipeAskedAt = 0;
				refreshTray();
			})
		);
		return ask;
	};
	/** The board's earlier marks gone for good, at the hub: said so only once the hub says it's done. */
	const wipeHistory = async () => {
		wipeAskedAt = 0;
		refreshTray();
		const board = state.board;
		const answer = await post(`/api/boards/${board}/history/clear`, {});
		if (answer.offline) return void toast("Can't reach the ContextPen hub: the history is still there");
		if (answer.refused) {
			if (!boardGone(answer, board)) toast(`Couldn't clear the history: ${reasonOf(answer)}`);
			return;
		}
		state.history = 0;
		state.historyItems = [];
		state.historyOpen = false;
		refreshTray();
		toast("History cleared");
	};

	/** The version of a page Claude made that's showing, from ?v=; the latest when none is named. */
	const shownVersion = () => {
		const asked = Number(new URLSearchParams(location.search).get("v"));
		return state.versions?.some((version) => version.n === asked) ? asked : (state.versions?.at(-1)?.n ?? null);
	};
	const viewingOlder = () => {
		const latest = state.versions?.at(-1)?.n;
		return Boolean(latest && shownVersion() !== latest);
	};
	const goToVersion = (n) => {
		const url = new URL(location.href);
		if (n === state.versions.at(-1)?.n) url.searchParams.delete("v");
		else url.searchParams.set("v", String(n));
		location.href = url.toString();
	};
	/** On a page or a shader Claude made that has changed: "Version 2 of 3", with the way back and forth, and to the latest. */
	const syncVersions = () => {
		const list = state.versions ?? [];
		versionsBar.hidden = list.length < 2;
		// The toast goes below the bar while it shows.
		host.classList.toggle("has-versions", list.length >= 2);
		if (list.length < 2) return;
		const index = Math.max(0, list.findIndex((version) => version.n === shownVersion()));
		const older = index < list.length - 1;
		const button = (label, title, n, disabled = false) => {
			const element = document.createElement("button");
			element.type = "button";
			element.textContent = label;
			element.title = title;
			element.disabled = disabled;
			element.addEventListener("click", () => goToVersion(n));
			return element;
		};
		const label = document.createElement("span");
		label.textContent = `${older ? "Earlier version" : "Version"} ${index + 1} of ${list.length}`;
		const parts = [button("‹", "The version before", list[index - 1]?.n, index === 0), label, button("›", "The version after", list[index + 1]?.n, !older)];
		if (older) parts.push(button(state.newerVersion ? "Newer version ›" : "Latest", "Back to the latest version", list.at(-1).n));
		versionsBar.classList.toggle("older", older);
		versionsBar.replaceChildren(...parts);
	};

	/**
	 * The page's address as the person knows it. A page the hub shows from an address of its own has the board's (the
	 * hub gives it, see hello): a dev server's on a live board, at the path shown here; a site's shown without its
	 * scripts, through the hub's /proxy, as it is.
	 */
	const pageAddress = () => {
		let page = null;
		try {
			page = state.page ? new URL(state.page) : null;
		} catch {
			page = null;
		}
		if (!page || page.origin === location.origin) return new URL(location.href);
		if (location.origin === HUB && location.pathname === "/proxy") return page;
		return new URL(location.pathname + location.search + location.hash, page);
	};

	/** The person's marks as a Markdown checklist, resolved ones ticked with Claude's answer: for an issue or a PR. */
	const marksAsMarkdown = () => {
		const own = [...state.marks.values()].map((entry) => entry.mark).filter((mark) => mark.author === "person").sort((a, b) => a.n - b.n);
		const address = pageAddress();
		const lines = [`## Marks on ${document.title || address.host}`, "", address.href, ""];
		for (const mark of own) {
			const note = mark.kind !== "text" && mark.note ? ` — "${mark.note.replace(/\s+/g, " ")}"` : "";
			const done = mark.status === "resolved";
			const answer = done && mark.answer ? ` — Claude: ${mark.answer}` : "";
			lines.push(`- [${done ? "x" : " "}] #${mark.n} ${mark.reading}${note}${answer}`);
		}
		return { text: lines.join("\n"), count: own.length };
	};
	const copyMarkdown = async () => {
		const { text, count } = marksAsMarkdown();
		if (!count) return toast("No marks to copy yet");
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			const area = Object.assign(document.createElement("textarea"), { value: text });
			area.style.cssText = "position:fixed;opacity:0;pointer-events:none";
			document.body.append(area);
			area.select();
			document.execCommand("copy");
			area.remove();
		}
		toast(`Copied ${count} mark${count === 1 ? "" : "s"} as Markdown`);
	};

	/** The board's earlier marks, from the hub, for the list. */
	const loadHistory = async () => {
		const answer = await fetch(`${HUB}/api/boards/${state.board}/history`, { headers: secretHeaders() }).then(
			(response) => response.json(),
			() => ({})
		);
		state.historyItems = Array.isArray(answer.history) ? answer.history : [];
		state.history = state.historyItems.length;
		refreshTray();
	};

	/** Makes a mark pulse for a moment: its number grows twice, its ink and words glow, so the eye finds it. */
	const pulse = (entry) => {
		const color = entry.mark.author === "claude" ? "245,42,101" : "37,99,235";
		entry.badge?.animate([{ transform: "scale(1)" }, { transform: "scale(1.7)" }, { transform: "scale(1)" }], {
			duration: 460,
			iterations: 2,
			easing: "ease-in-out",
		});
		const glow = [
			{ filter: `drop-shadow(0 0 0 rgba(${color},0))` },
			{ filter: `drop-shadow(0 0 10px rgba(${color},0.95))` },
			{ filter: `drop-shadow(0 0 0 rgba(${color},0))` },
		];
		for (const element of [entry.group, entry.note]) element?.animate(glow, { duration: 1000, easing: "ease-in-out" });
	};

	/** Takes the person to a mark: a video goes to its moment first, the page scrolls to it, and it pulses. */
	const revealMark = async (id) => {
		const entry = state.marks.get(id);
		if (!entry) return;
		// On another page of the site: nothing of it is on this one to go to.
		if (sortByPage(entry)) return void toast(`Mark ${entry.mark.n} is on another page of this site: ${clean(entry.mark.page, 80)}`);
		// A mark on a recording: the recording opens at its place (and a comment with no ink has nothing else to show).
		const on = entry.mark.recording;
		if (on?.id) {
			await openRecording(on.id, null, { at: on.at ?? on.from ?? 0 });
			if (!entry.mark.ink && !entry.mark.stroke) return;
		}
		if (state.inkHidden) toggleInk(true);
		for (const { handler } of state.surfaces) await handler.reveal?.(entry.mark);
		applyVisibility(entry);
		await sleep(40);
		// The mark as it shows (its ink, number and words), scrolled to through whatever its target scrolls in.
		const shows = () => {
			const box = entryBox(entry);
			return box ? [{ x: box.x - scrollX, y: box.y - scrollY, width: box.width, height: box.height }] : [];
		};
		if (shows().length) await bringIntoView(shows, { element: entry.live?.element ?? anchorOf(entry) });
		pulse(entry);
	};

	let toastTimer = null;
	/** A toast that stays up until it's dealt with (Claude's change, waiting to load): back once a passing one goes. */
	let stickyToast = null;
	/**
	 * A short line at the top of the page; with an action (Undo), a button that does it. `sticky` keeps it up; `ms`,
	 * for a longer line, how long it stays.
	 */
	const toast = (words, { action, run, sticky = false, ms = null } = {}) => {
		if (sticky) stickyToast = { words, action, run };
		toastEl.replaceChildren(document.createTextNode(words));
		if (action && run) {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = `${action}${action === "Undo" ? " (⌘Z)" : ""}`;
			button.addEventListener("click", () => {
				toastEl.classList.remove("on");
				if (sticky) stickyToast = null;
				run();
			});
			toastEl.append(button);
		}
		toastEl.classList.add("on");
		clearTimeout(toastTimer);
		if (sticky) return;
		toastTimer = setTimeout(() => {
			if (stickyToast) toast(stickyToast.words, { ...stickyToast, sticky: true });
			else toastEl.classList.remove("on");
		}, ms ?? (action ? 5000 : 2600));
	};

	let captionTimer = null;
	/**
	 * Which line of Claude's is the latest: an older one still being typed stops, and only the latest hides the
	 * caption.
	 */
	let captionTurn = 0;
	const say = async (words) => {
		const turn = ++captionTurn;
		const said = caption.querySelector(".said");
		caption.classList.add("on");
		clearTimeout(captionTimer);
		const line = clean(words, 400);
		await typeInto(said, line, document.visibilityState === "visible", () => turn === captionTurn);
		if (turn !== captionTurn) return;
		// Up long enough to read the line as shown (cut to 400 characters), not the words as sent.
		captionTimer = setTimeout(() => caption.classList.remove("on"), Math.max(4000, line.length * 70));
	};

	/** Claude cleared some marks: the pencil turns over and rubs out the first few in view; the rest fade. */
	const claudeErase = async (ids) => {
		for (const id of ids) forget(id);
		const entries = ids.map((id) => state.marks.get(id)).filter(Boolean);
		if (entries.length === 0) return;
		for (const entry of entries) state.marks.delete(entry.mark.id);
		if (reading && ids.includes(reading.markId)) hideReading();
		refreshTray();
		const view = viewBounds();
		const inView = (entry) => {
			const box = entryBox(entry);
			return box && overlapArea(box, view) > 0;
		};
		const rubbed = document.visibilityState === "visible" ? entries.filter((entry) => !entry.quiet && isShown(entry) && inView(entry)).slice(0, 3) : [];
		for (const entry of entries) if (!rubbed.includes(entry)) fadeEntry(entry);
		state.busy += 1;
		syncPresence();
		try {
			for (const entry of rubbed) await rubOut(entry);
		} finally {
			state.busy -= 1;
			syncPresence();
			if (rubbed.length) restPencil();
			if (document.visibilityState === "visible") {
				setTimeout(() => {
					for (const entry of entries) dropEntry(entry);
				}, 300);
			} else for (const entry of entries) dropEntry(entry);
		}
	};

	/** Claude on the dock: grey with no hub, amber with no session for this project, green with one; turning while it works. */
	const syncPresence = () => {
		const { listening, working } = state.claude;
		presence.classList.toggle("live", state.connected && listening);
		presence.classList.toggle("hub", state.connected && !listening);
		presence.classList.toggle("busy", state.busy > 0 || (state.connected && working));
		if (state.connected) state.seenHub = true;
		const busy = state.busy > 0 || (state.connected && working);
		setOrbitState(presence.querySelector(".cp-orbit"), busy ? "working" : !state.connected && !state.seenHub && !state.forgotten ? "loading" : "");
		presence.title = state.forgotten
			? forgottenWords()
			: !state.connected
				? "Not connected to the ContextPen hub"
				: state.noProject
					? NO_PROJECT
					: !listening
						? "No Claude session has this project open: your marks wait for one"
						: working
							? "Claude is working"
							: sendsElsewhere()
								? "Claude has this project open: your marks go with your next message, or press Send in Claude Code"
								: "Claude has this project open: Send, or your marks go with your next message";
		syncSend();
	};

	// --- Send: the marks go to Claude now ----------------------------------------------------------------------

	const sendState = { busy: false, timer: null };
	const syncSend = () => {
		const count = waitingMarks().length;
		sendButton.hidden = state.forgotten || sendsElsewhere() || (count === 0 && !sendState.busy);
		// Where the dock is narrow, it keeps Send's room while Send is away, but only on a board that has one.
		dock.classList.toggle("has-send", !sendButton.hidden);
		dock.classList.toggle("sendless", state.forgotten || sendsElsewhere());
		// The keys card names ⌘↵ only where it sends: a key pressed on a page with scripts of its own can't.
		for (const row of keysCard.querySelectorAll("[data-send]")) row.hidden = sendsElsewhere() || framed();
		if (sendButton.tagName === "BUTTON") sendButton.disabled = sendState.busy;
		sendButton.classList.toggle("busy", sendState.busy);
		sendButton.classList.toggle("away", !state.connected || !state.claude.listening);
		sendButton.querySelector(".words").textContent = sendState.busy ? "Sending…" : `Send ${count}`;
		sendButton.title = state.noProject
			? NO_PROJECT
			: !state.claude.listening
				? "No Claude session has this project open: your marks go with your next message"
				: `Send ${count === 1 ? "this mark" : `these ${count} marks`} to Claude now${framed() ? "" : " (⌘↵)"}`;
		// The hub's frame over the dock's Send, once there's a board to send for.
		if (framed() && !sendButton.classList.contains("framed")) frameSend(sendButton);
	};

	// --- Send on a page with scripts of its own: the hub presses it -------------------------------------------------------------

	/** The hub's Send frames on the page, each with the face it lies over and what to do once its send is answered. */
	const sendFrames = new Map();
	/**
	 * Lays the hub's Send over `face`, which the kit draws (the dock's Send, a mark's in its pill or its row): a
	 * see-through frame of the hub's origin that takes the click, for all the board's waiting marks or the ones named.
	 * No script of the page reaches into it, and the hub takes a Send from nowhere else, so what's pressed there is
	 * pressed by the person. Until the frame says it's ready (or if the page keeps it from loading), a click on the
	 * face says where the marks go instead.
	 */
	const frameSend = (face, ids = null, { done = null } = {}) => {
		// Not before the hub has said this board's Send is its frame: for any other board it has none to give.
		if (state.sendWay !== "frame" || !state.board) return face;
		const frame = document.createElement("iframe");
		frame.className = "send-frame";
		frame.title = "Send to Claude";
		frame.src = `${HUB}/send-frame?board=${encodeURIComponent(state.board)}${ids ? `&ids=${ids.map(encodeURIComponent).join(",")}` : ""}`;
		face.classList.add("framed");
		face.append(frame);
		face.addEventListener("click", () => {
			if (!face.classList.contains("ready")) toast(`Send couldn't load on this page: ${PAGE_SEND.charAt(0).toLowerCase()}${PAGE_SEND.slice(1)}`, { ms: 6_000 });
		});
		sendFrames.set(frame, { face, done });
		return face;
	};
	/**
	 * A mark's own Send, for its pill or its row: the kit's button on the hub's pages, and where the page runs scripts
	 * of its own, the same word with the hub's frame over it. `done` runs once the send is on its way.
	 */
	const markSend = (id, { className, done = null }) => {
		const face = document.createElement(framed() ? "span" : "button");
		face.className = className;
		face.textContent = "Send";
		if (framed()) return frameSend(face, [id], { done });
		face.type = "button";
		face.title = "Send this mark to Claude now";
		face.addEventListener("click", () => {
			done?.();
			sendNow([id]);
		});
		return face;
	};
	/** Send is one click away, and no key can make it: the dock's Send says so by moving. */
	const pointAtSend = () => {
		const count = waitingMarks().length;
		if (count === 0) return void toast("Nothing waiting to send");
		toast(`Click Send to send ${count === 1 ? "your mark" : `your ${count} marks`} to Claude: on this page a key can't press it`, { ms: 5_000 });
		sendButton.classList.remove("nudge");
		void sendButton.offsetWidth;
		sendButton.classList.add("nudge");
	};
	addEventListener("message", (event) => {
		if (event.origin !== HUB || event.data?.contextpen !== "send-frame") return;
		let from = null;
		for (const [frame, its] of sendFrames) {
			// A frame off the page went with the face it lay over. Not while the whole layer is off (see keepLayer): its
			// frames come back with it, and load again.
			if (!frame.isConnected && host.isConnected) sendFrames.delete(frame);
			else if (frame.contentWindow === event.source) from = its;
		}
		if (!from) return;
		const said = event.data;
		if (said.ready) from.face.classList.add("ready");
		if ("focus" in said) from.face.classList.toggle("focus", said.focus === true);
		if (said.flush) {
			// A note still open is kept, and marks still on their way to the hub go first: then the frame sends.
			closeEditor(true);
			Promise.all([...sending.values()]).then(() => event.source?.postMessage({ contextpen: "send", flushed: true }, HUB));
		}
		if (said.sending) {
			sendState.busy = true;
			syncSend();
			awaitTaken();
		}
		if (said.answer && typeof said.answer === "object") {
			if (!said.answer.ok) sendFailed(said.answer, state.board);
			from.done?.();
		}
	});

	/** After a send the hub took: if Claude hasn't taken the marks in a while, the page says where they'll go. */
	const awaitTaken = () => {
		clearTimeout(sendState.timer);
		sendState.timer = setTimeout(() => {
			sendState.busy = false;
			syncSend();
			toast("Claude hasn't taken them yet: they'll go with your next message");
		}, 20_000);
	};
	/** A send the hub didn't take: Send is free again, and the page says why. */
	const sendFailed = (answer, board) => {
		clearTimeout(sendState.timer);
		sendState.busy = false;
		// The hub has no such board any more: the page says so in the dock, not here.
		if (boardGone(answer, board)) return void syncSend();
		// Refused as a board with no Send on its page: its Send goes, as it would have if the page had known.
		if (answer.fromPage) state.sendWay = "claude";
		if (typeof answer.noProject === "boolean") state.noProject = answer.noProject;
		syncPresence();
		refreshTray();
		toast(
			answer.offline
				? "Can't reach the ContextPen hub"
				: answer.noProject
					? NO_PROJECT
					: answer.fromPage
						? `${PAGE_SEND}: a page's own Send doesn't reach Claude`
						: answer.refused
							? `Couldn't send: ${reasonOf(answer)}`
							: answer.listening === false
								? "No Claude session has this project open: your marks go with your next message"
								: "Nothing waiting to send"
		);
	};

	/**
	 * The page's waiting marks go to Claude now, through the session that has this project open: all of them, or
	 * the ones named. While Claude works, this is the only way marks reach its turn.
	 */
	const sendNow = async (ids = null) => {
		if (sendState.busy) return;
		if (state.forgotten) return void toast(forgottenWords());
		closeEditor(true);
		// A board with no Send on its page (⌘↵, the review's, the page's script's): it says so.
		if (sendsElsewhere()) {
			toast(state.noProject ? NO_PROJECT : PAGE_SEND);
			return;
		}
		// Where Send is the hub's to press, nothing the page runs presses it: a key, the review's ⌘↵ or a script only
		// points at it.
		if (framed()) return void pointAtSend();
		const going = ids ? waitingMarks().filter((entry) => ids.includes(entry.mark.id)) : waitingMarks();
		if (going.length === 0) {
			toast("Nothing waiting to send");
			return;
		}
		sendState.busy = true;
		syncSend();
		// Marks still on their way to the hub go first.
		await Promise.all([...sending.values()]);
		const board = state.board;
		const answer = await post("/api/send", { board, ...(ids ? { ids } : {}) });
		if (!answer.ok) return void sendFailed(answer, board);
		awaitTaken();
	};

	// --- What Claude reads about the page --------------------------------------------------------------------------------------

	/** The most of the page Claude reads in one outline, and of the words in view in it. */
	const OUTLINE_MOST = 9000;
	const IN_VIEW_MOST = 1200;
	/**
	 * The page as Claude reads it, with ids to draw on. Each list stops at so many and says how many more there are.
	 * Past OUTLINE_MOST the lists are cut short, with a line that says so, and what's in view and how far down the page
	 * is scrolled still end it.
	 */
	const outline = () => {
		const lines = [`Page: ${clean(document.title, 120)} (${location.href})`];
		/** What shows of a kind, the first `max` of it, and how many more there are. */
		const take = (selector, max) => {
			const all = [...document.querySelectorAll(selector)].filter((element) => !isOurs(element) && isVisible(element) && rectOf(element).width > 0);
			return { list: all.slice(0, max), more: Math.max(0, all.length - max) };
		};
		/** What a list leaves out: how many, and how to draw on one anyway. */
		const more = (count) => `(+${count} more, not listed: draw on one by its words)`;
		const headings = take("h1,h2,h3", 20);
		if (headings.list.length) {
			const named = headings.list.map((element) => `[${refOf(element)}] ${element.tagName.toLowerCase()} "${labelOf(element)}"`);
			lines.push(`Headings: ${named.join("; ")}${headings.more ? ` ${more(headings.more)}` : ""}`);
		}
		const actions = take("a[href],button,[role=button],input,select,textarea", 60);
		if (actions.list.length) {
			const named = actions.list.map((element) => {
				const description = describe(element);
				const href = element.tagName === "A" ? element.getAttribute("href") : null;
				return `[${description.ref}] ${description.role} "${description.label}"${description.state ? ` (${description.state})` : ""}${href ? ` → ${href}` : ""}`;
			});
			lines.push("Links, buttons and fields:", ...named.map((line) => `- ${line}`));
			if (actions.more) lines.push(`- ${more(actions.more)}`);
		}
		const cards = take("article,[data-ink-card],[data-ink-name],figure,img,table", 30);
		if (cards.list.length) {
			lines.push("Cards, pictures and tables:", ...cards.list.map((element) => `- [${refOf(element)}] ${roleOf(element)} "${labelOf(element)}"`));
			if (cards.more) lines.push(`- ${more(cards.more)}`);
		}
		const canvases = canvasOutline();
		if (canvases.length) lines.push("Canvases:", ...canvases.map((line) => (line.startsWith("  ") ? line : `- ${line}`)));
		const marksNow = [...state.marks.values()].map((entry) => {
			const { mark } = entry;
			const off = isElsewhere(entry) ? ` (on another page of the site: ${clean(mark.page, 120)})` : "";
			return `#${mark.n} (${mark.author === "claude" ? "Claude's" : "theirs"}) ${mark.context ?? mark.reading}${off}`;
		});
		if (marksNow.length) lines.push("Marks on the page:", ...marksNow.map((line) => `- ${line}`));
		// The words in view, each run of them up to 200 characters so one long paragraph doesn't fill it all; said to be cut
		// short when any of them, or all together, is.
		const viewed = textNodes((rect) => rect.bottom > 0 && rect.top < innerHeight);
		const runs = viewed.map((node) => clean(node.data, Infinity));
		const inView = clean(runs.map((words) => clean(words, 200)).join(" "), Infinity);
		const cut = viewed.length >= 800 || runs.some((words) => words.length > 200) || inView.length > IN_VIEW_MOST;
		const end = [`In view: ${clean(inView, IN_VIEW_MOST)}${cut ? " (cut short)" : ""}`, `Scrolled ${Math.round((scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight)) * 100)}% down.`];
		const text = [...lines, ...end].join("\n");
		if (text.length <= OUTLINE_MOST) return text;
		// Too long: the lists are cut at a line, said so, and what's in view still ends it.
		const tail = end.join("\n");
		const head = lines.join("\n");
		const room = Math.max(0, OUTLINE_MOST - tail.length - 120);
		const at = head.lastIndexOf("\n", room);
		const kept = head.slice(0, at > room / 2 ? at : room);
		return `${kept}\n… (the outline is cut here: ${head.length - kept.length} more characters of it left out; what's in view follows)\n${tail}`;
	};

	const runCommand = async (cmd) => {
		const own = state.handlers.get(cmd.type);
		if (own) return own(cmd);
		switch (cmd.type) {
			case "draw":
				return claudeDraw(cmd);
			case "say":
				say(cmd.text ?? "");
				return { ok: true };
			case "outline":
				return { ok: true, text: outline() };
			case "record":
				return recordForClaude(cmd);
			// Sent to this page by its board, a canvas's change has nothing here to change.
			case "canvas":
				return { ok: false, error: "This page takes no canvas changes: they go to a canvas board (contextpen boards lists them)." };
			default:
				return { ok: false, error: `Unknown command ${cmd.type}.` };
		}
	};

	// --- Keeping ink on what it marks ------------------------------------------------------------------------------------------------

	/** The ink's clips: one for each mark whose target a box round it cuts short (see clipInk). */
	const clipDefs = svg("defs");
	ink.prepend(clipDefs);
	let clipCount = 0;

	/** Whether a box places what's absolutely placed or fixed inside it, as a transform or a filter makes it do. */
	const placesInside = (style) =>
		style.transform !== "none" ||
		style.perspective !== "none" ||
		style.filter !== "none" ||
		/paint|layout|strict|content/.test(style.contain) ||
		/transform|perspective|filter/.test(style.willChange);
	/** Whether a box of this display cuts off what overflows it: an inline box doesn't, nor a table, nor no box at all. */
	const cutsOff = (display) => !/^(inline|contents|none|table|inline-table|table-row|table-row-group|table-column|table-column-group|table-header-group|table-footer-group)$/.test(display);

	/**
	 * The boxes round an element that cut off what overflows them, nearest first: only those it's placed through (one
	 * placed absolutely escapes the boxes up to the one it's placed in; one fixed, all of them), and with whether each
	 * scrolls. Into a shadow root's host, too.
	 */
	const clippersOf = (element) => {
		const found = [];
		let placed = getComputedStyle(element).position;
		const up = (node) => node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
		for (let node = up(element); node && node !== document.body && node !== document.documentElement; node = up(node)) {
			const style = getComputedStyle(node);
			if (placed === "fixed" && !placesInside(style)) continue;
			if (placed === "absolute" && style.position === "static" && !placesInside(style)) continue;
			// It's placed in this box: from here up, this box's own place says what's round it.
			placed = style.position;
			const clipsX = style.overflowX !== "visible";
			const clipsY = style.overflowY !== "visible";
			if ((clipsX || clipsY) && cutsOff(style.display)) found.push({ node, clipsX, clipsY, scrolls: /auto|scroll|overlay/.test(`${style.overflowX} ${style.overflowY}`) });
		}
		return found;
	};

	/** What shows through some boxes on the screen, where they all overlap: inside their borders and scrollbars. */
	const seenThrough = (clippers) => {
		const seen = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
		for (const { node, clipsX, clipsY } of clippers) {
			if (!node.isConnected) continue;
			const rect = node.getBoundingClientRect();
			const left = rect.left + node.clientLeft;
			const top = rect.top + node.clientTop;
			if (clipsX) {
				seen.left = Math.max(seen.left, left);
				seen.right = Math.min(seen.right, left + node.clientWidth);
			}
			if (clipsY) {
				seen.top = Math.max(seen.top, top);
				seen.bottom = Math.min(seen.bottom, top + node.clientHeight);
			}
		}
		return seen;
	};
	const holdsWhole = (seen, box) =>
		box.x >= seen.left - 1 && box.y >= seen.top - 1 && box.x + box.width <= seen.right + 1 && box.y + box.height <= seen.bottom + 1;
	const showsIn = (seen, box) => box.x < seen.right && box.x + box.width > seen.left && box.y < seen.bottom && box.y + box.height > seen.top;

	/**
	 * The page's own bars, which stay put as the page scrolls under them (a sticky header, a fixed footer or side bar):
	 * each with the side of the window it's on and its inner edge there, on the screen. Ink, numbers and notes go under
	 * them as the page does (see clipInk), but for marks on what's in one. A bar is found where bars are, at the window's
	 * edges, by what's on top there: a handful of looks once a layout or a frame of scrolling, so a page with none costs
	 * no more than that, and its marks no more than before.
	 */
	let bars = [];
	/** The bars the last look found, and when: a scroll measures them again, and looks afresh every BARS_LOOK at most. */
	let barElements = [];
	let barsAt = -Infinity;
	/**
	 * How often the window's edges are looked at again while the page scrolls, in ms: a look asks the page what's on top
	 * at a point, which costs a scrolled page about as much as a frame's layout, so most frames measure the bars found.
	 */
	const BARS_LOOK = 120;
	/** How far in from the window's edge a bar may start: a header floating a little way down is one too. */
	const BAR_REACH = 32;
	/** Whether a box hides what's under it: a fill, a picture, or a blur of what's behind it. A see-through bar doesn't. */
	const hidesUnder = (style) =>
		style.backgroundImage !== "none" || (Boolean(style.backdropFilter) && style.backdropFilter !== "none") || alphaOf(style.backgroundColor) > 0.25;
	/** The boxes that may be bars: what stays put round what's on top at the window's edges, and hides what's under it. */
	const findBars = () => {
		const { width, height } = seenBounds();
		const found = new Set();
		/** The bar at a point, if one's there: found now or before. */
		const look = (x, y) => {
			const hit = document.elementFromPoint(x, y);
			// The outermost box round what's on top there that stays put as the page scrolls.
			let bar = null;
			for (let node = hit && isOurs(hit) ? topElementAt({ x, y }) : hit; node instanceof Element && node !== document.body && node !== document.documentElement; node = node.parentElement) {
				const { position } = getComputedStyle(node);
				if (position === "fixed" || position === "sticky") bar = node;
			}
			if (!bar || found.has(bar)) return bar;
			// Filled there, by itself or by something in it (a layer of its own behind its links).
			if (document.elementsFromPoint(x, y).some((element) => bar.contains(element) && hidesUnder(getComputedStyle(element)))) found.add(bar);
			return found.has(bar) ? bar : null;
		};
		// From the top down and the foot up, past each bar to one stacked against it (a header under a notice).
		const inFrom = (x, y, way, more = 2) => {
			const bar = look(x, y);
			if (!bar || !more) return bar;
			const rect = bar.getBoundingClientRect();
			inFrom(x, way > 0 ? rect.bottom + 4 : rect.top - 4, way, more - 1);
			return bar;
		};
		for (const x of [width * 0.3, width * 0.7]) {
			if (!inFrom(x, 4, 1)) inFrom(x, BAR_REACH, 1);
			if (!inFrom(x, height - 4, -1)) inFrom(x, height - BAR_REACH, -1);
		}
		look(4, height / 2);
		look(width - 4, height / 2);
		return [...found];
	};
	/** Which of some boxes are bars where they are now, each with its side of the window and its inner edge there. */
	const barsOf = (elements) => {
		const { width, height } = seenBounds();
		const boxes = elements.filter((element) => element.isConnected).map((element) => ({ element, rect: element.getBoundingClientRect() }));
		// Along an edge, most of the way across the window and thin the other way: not a dialog over the page.
		const across = ({ rect }) => rect.width >= width / 2 && rect.height <= height * 0.4;
		const down = ({ rect }) => rect.height >= height / 2 && rect.width <= width * 0.4;
		const measured = [];
		const taken = new Set();
		const take = (box, side, edge) => {
			taken.add(box);
			measured.push({ element: box.element, side, edge });
		};
		// From the window's edge in, each bar starting where the one before it ends: a header under a notice is one too.
		let top = BAR_REACH;
		for (const box of boxes.filter(across).sort((a, b) => a.rect.top - b.rect.top)) {
			if (box.rect.top > top || box.rect.bottom <= 0) continue;
			take(box, "top", box.rect.bottom);
			top = Math.max(top, box.rect.bottom + BAR_REACH / 4);
		}
		let bottom = height - BAR_REACH;
		for (const box of boxes.filter((one) => across(one) && !taken.has(one)).sort((a, b) => b.rect.bottom - a.rect.bottom)) {
			if (box.rect.bottom < bottom || box.rect.top >= height) continue;
			take(box, "bottom", box.rect.top);
			bottom = Math.min(bottom, box.rect.top - BAR_REACH / 4);
		}
		for (const box of boxes.filter((one) => down(one) && !taken.has(one))) {
			if (box.rect.left <= BAR_REACH && box.rect.right > 0) take(box, "left", box.rect.right);
			else if (box.rect.right >= width - BAR_REACH && box.rect.left < width) take(box, "right", box.rect.left);
		}
		return measured;
	};
	/** The page's bars, looked for afresh: once a layout, for all its marks. A page with no marks has none to look for. */
	const lookForBars = () => {
		barElements = state.marks.size ? findBars() : [];
		barsAt = performance.now();
		bars = barsOf(barElements);
		return bars;
	};
	/** The page's bars once it scrolled: those found, where they are now (a header that hides goes), looked for now and then. */
	const barsScrolled = () => (performance.now() - barsAt > BARS_LOOK ? lookForBars() : (bars = barsOf(barElements)));
	/** The page's bars as last measured, looked for afresh once that's a while ago. */
	const barsNow = () => (performance.now() - barsAt > 250 ? lookForBars() : bars);
	/** What a mark is on: what a freehand mark was drawn on, what a generated one was drawn round. */
	const targetOf = (entry) => (entry.mark.stroke ? anchorOf(entry) : (entry.live?.element ?? null));
	/**
	 * What of the window the page's bars leave, but those `target` is in, as its edges on the screen; null where no bar
	 * is in the way.
	 */
	const clearOf = (target) => {
		let clear = null;
		for (const bar of barsNow()) {
			if (target instanceof Node && bar.element.contains(target)) continue;
			clear ??= { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
			if (bar.side === "top") clear.top = Math.max(clear.top, bar.edge);
			else if (bar.side === "bottom") clear.bottom = Math.min(clear.bottom, bar.edge);
			else if (bar.side === "left") clear.left = Math.max(clear.left, bar.edge);
			else clear.right = Math.min(clear.right, bar.edge);
		}
		return clear;
	};
	/** The parts of the window a mark's note keeps out of, as page boxes: from each bar, but its own, to the window's edge. */
	const barStrips = (entry) => {
		const clear = clearOf(targetOf(entry));
		if (!clear) return [];
		const { x, y, width, height } = seenBounds();
		return [
			clear.top > 0 && { x, y, width, height: clear.top },
			clear.bottom < height && { x, y: y + clear.bottom, width, height: height - clear.bottom },
			clear.left > 0 && { x, y, width: clear.left, height },
			clear.right < width && { x: x + clear.right, y, width: width - clear.right, height },
		].filter(Boolean);
	};
	/** The cuts a bar made in a mark's number or note, as set: the browser gives back its own way of writing one. */
	const barCuts = new WeakMap();
	/**
	 * A mark's number or note cut where the page's bars cover it (`clear`, as clearOf gives it), only past their edges;
	 * `box` is where it is on the screen.
	 */
	const cutUnder = (element, clear, box) => {
		if (!element) return;
		let clip = "";
		if (clear && box) {
			const past = [clear.top - box.top, box.right - clear.right, box.bottom - clear.bottom, clear.left - box.left];
			// What isn't cut on a side reaches far past it: a resolved number's answer, beside it, stays whole.
			if (past.some((cut) => cut > 0)) clip = `inset(${past.map((cut) => (cut > 0 ? `${Math.ceil(cut)}px` : "-100vmax")).join(" ")})`;
		}
		if ((barCuts.get(element) ?? "") === clip) return;
		barCuts.set(element, clip);
		element.style.clipPath = clip;
	};

	/** Where a mark's target is on the screen now: what a freehand mark was drawn on, what a generated one was drawn round. */
	const clipTargetOf = (entry) => {
		if (entry.mark.stroke) {
			const element = anchorOf(entry);
			if (element?.isConnected) return { element, box: rectOf(element) };
			// On nothing (an empty spot), its own ink is what it's on: what the page's bars cover of it goes under them.
			const ink = entry.mark.stroke.anchor ? null : drawnBoxOf(entry);
			const shift = entry.shift ?? { x: 0, y: 0 };
			return ink ? { element: null, box: { ...ink, x: ink.x + shift.x - scrollX, y: ink.y + shift.y - scrollY } } : null;
		}
		const element = entry.live?.element;
		// Drawn round what a surface found (a moment of a video's frame), with no element of its own: where its rects are.
		if (element && !element.isConnected) return null;
		// A thing in a canvas is where its canvas is, as far as the boxes round it go: its page needn't be asked again.
		if (element instanceof HTMLCanvasElement) return { element, box: rectOf(element) };
		const rects = entry.live?.rects().filter((rect) => finiteBox(rect) && (rect.width > 0 || rect.height > 0)) ?? [];
		return rects.length ? { element: element ?? null, box: unionBox(rects) } : null;
	};

	/** Where two parts of the screen that show overlap; either alone where there's only one. */
	const meet = (a, b) =>
		a && b ? { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) } : (a ?? b);
	/** Sets an attribute only where it changes: ink kept to the page's bars is seen to a frame at a time as it scrolls. */
	const setOnce = (element, name, value) => {
		if (element.getAttribute(name) !== value) element.setAttribute(name, value);
	};
	/** A part of the screen that shows, as the page has it: where it is once the page scrolls on. */
	const onPageOf = (part) => ({ left: part.left + scrollX, top: part.top + scrollY, right: part.right + scrollX, bottom: part.bottom + scrollY });

	/**
	 * Keeps a mark's ink to what shows of its target in the boxes round it, so a mark on a list item scrolled out of its
	 * panel doesn't slide out over the header with it, and to what the page's bars (a sticky header, a fixed footer)
	 * leave of the window, so ink on what scrolls under a header goes under it too. While the target shows whole the
	 * ink is as drawn (past a box's edge, if it was); cut off by a box or a bar, the ink is cut there too; out of sight,
	 * the ink, its number and its note go (`clippedOut`) until it's back. A box that only hides what overflows it (a
	 * rounded card) counts only if it held the target whole when the mark was placed: what it cuts off by design isn't
	 * the mark's to lose. A bar cuts the mark's number and note where it covers them, whatever the target does.
	 */
	const clipInk = (entry) => {
		if (!entry.group || entry.quiet || entry.anchorHidden || entry.elsewhere) return;
		const target = clipTargetOf(entry);
		if (!target || !finiteBox(target.box) || (!target.box.width && !target.box.height)) return;
		if (entry.clipFor !== target.element) {
			entry.clipFor = target.element;
			entry.clippers = target.element ? clippersOf(target.element).filter((clipper) => clipper.scrolls || holdsWhole(seenThrough([clipper]), target.box)) : [];
		}
		const panels = entry.clippers.length ? seenThrough(entry.clippers) : null;
		// The page's bars, but those the target is in: they cover it as they cover the page.
		const clear = clearOf(target.element);
		const seen = meet(panels, clear);
		const out = Boolean(seen) && !showsIn(seen, target.box);
		const cut = seen && !out && !holdsWhole(seen, target.box) ? seen : null;
		// While a box cuts the ink, its number and its note show only where the box shows what's under them.
		const boxCut = panels && !out && !holdsWhole(panels, target.box) ? panels : null;
		// All measured before anything changes: a mark kept to its bars a frame at a time costs a layout at most.
		const [badgeBox, noteBox] = [entry.badge, entry.note].map((element) => (element?.isConnected && (boxCut || clear) ? element.getBoundingClientRect() : null));
		const cutOff = (box) => {
			if (!boxCut || !box) return false;
			const middle = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
			return middle.x < boxCut.left || middle.x > boxCut.right || middle.y < boxCut.top || middle.y > boxCut.bottom;
		};
		// What the mark has on the page, where it is on it, while bars are about: a scroll of the page leaves that be (see
		// nearBars).
		const reach = clear ? unionBox([target.box, badgeBox, noteBox].filter(Boolean)) : null;
		entry.reach = reach && onPageOf({ left: reach.x, top: reach.y, right: reach.x + reach.width, bottom: reach.y + reach.height });
		entry.barred = Boolean(reach) && !holdsWhole(clear, reach);
		if (cut) {
			if (!entry.clipEl) {
				entry.clipEl = svg("clipPath", { id: `contextpen-clip-${(clipCount += 1)}`, clipPathUnits: "userSpaceOnUse" });
				entry.clipEl.append(svg("rect"));
				clipDefs.append(entry.clipEl);
			}
			// In the ink's own place, less how far the mark has moved since it was drawn: the clip moves with the group.
			const shift = entry.shift ?? { x: 0, y: 0 };
			const far = 1e6;
			const left = Number.isFinite(cut.left) ? cut.left + scrollX - shift.x : -far;
			const top = Number.isFinite(cut.top) ? cut.top + scrollY - shift.y : -far;
			const right = Number.isFinite(cut.right) ? cut.right + scrollX - shift.x : far;
			const bottom = Number.isFinite(cut.bottom) ? cut.bottom + scrollY - shift.y : far;
			const rect = entry.clipEl.firstChild;
			setOnce(rect, "x", String(left));
			setOnce(rect, "y", String(top));
			setOnce(rect, "width", String(Math.max(0, right - left)));
			setOnce(rect, "height", String(Math.max(0, bottom - top)));
			setOnce(entry.group, "clip-path", `url(#${entry.clipEl.id})`);
		} else entry.group.removeAttribute("clip-path");
		// Where it shows, on the page: a picked shape's handles show only inside it, and the eraser rubs out only there.
		const shows = cut ?? clear;
		entry.cutDoc = shows ? onPageOf(shows) : null;
		const badgeCut = cutOff(badgeBox);
		const noteCut = cutOff(noteBox);
		if (Boolean(entry.clippedOut) !== out || Boolean(entry.badgeCut) !== badgeCut || Boolean(entry.noteCut) !== noteCut) {
			Object.assign(entry, { clippedOut: out, badgeCut, noteCut });
			applyVisibility(entry);
		}
		// A bar covers them where it's over them, as it covers the page there: they slide under it as the page does.
		cutUnder(entry.badge, clear, badgeBox);
		cutUnder(entry.note, clear, noteBox);
	};

	/**
	 * Whether a scroll of the page could change how its bars cut a mark: what the mark has on the page reaches a bar's
	 * edge now, or a bar cut it before. Told from where it was when last kept to them, which such a scroll doesn't move.
	 */
	const nearBars = (entry) => {
		const { reach } = entry;
		if (!reach) return true;
		const clear = clearOf(targetOf(entry));
		const box = { x: reach.left - scrollX, y: reach.top - scrollY, width: reach.right - reach.left, height: reach.bottom - reach.top };
		if (!clear || holdsWhole(clear, box)) return Boolean(entry.barred);
		// Wholly under a bar, and gone with it already: nothing more to do.
		return !(entry.clippedOut && !showsIn(clear, box));
	};

	const applyVisibility = (entry) => {
		// Out of sight in a box it scrolls in (see clipInk): the mark goes with it, its number and note too; cut by the
		// box, its number or its note where the box doesn't show them. A mark of another page of the site than the one
		// showing (see isElsewhere) isn't on this one at all.
		const shown = state.isVisible(entry.mark) && !entry.clippedOut && !entry.elsewhere;
		entry.shown = shown;
		if (entry.group) entry.group.style.display = shown ? "" : "none";
		if (entry.badge) entry.badge.style.visibility = shown && !entry.badgeCut ? "" : "hidden";
		if (entry.note) entry.note.style.visibility = shown && !entry.noteCut ? "" : "hidden";
		// On something not showing now (a menu closed again): faint where it was, until that shows again. The ink's
		// own opacity (a resolved mark's, the eraser's) still has the last word.
		const away = Boolean(entry.anchorHidden);
		if (away) entry.group?.setAttribute("opacity", "0.3");
		else entry.group?.removeAttribute("opacity");
		entry.note?.classList.toggle("offstage", away);
		if (entry.badge) {
			entry.badge.classList.toggle("offstage", away);
			entry.badge.title = awayTitle(entry, entry.badge.title);
		}
	};

	/** Where a generated mark's targets are now, in page coordinates; null when one has left the page. */
	const liveBoxes = (entry) => {
		const { live } = entry;
		if (!live || (live.element && !live.element.isConnected) || (live.fromElement && !live.fromElement.isConnected)) return null;
		const rects = live.rects().map(toDoc);
		if (rects.length === 0) return null;
		const fromRects = live.fromRects ? live.fromRects().map(toDoc) : null;
		if (fromRects && fromRects.length === 0) return null;
		return { box: unionBox(rects), fromBox: fromRects ? unionBox(fromRects) : null };
	};

	const near = (a, b) => Math.abs(a - b) < 0.75;
	const sameSize = (a, b) => Boolean(a && b) && near(a.width, b.width) && near(a.height, b.height);

	/** Moves a generated mark's ink, number and label together. */
	const nudge = (entry, dx, dy) => {
		entry.shift = { x: entry.shift.x + dx, y: entry.shift.y + dy };
		entry.group?.setAttribute("transform", `translate(${entry.shift.x} ${entry.shift.y})`);
		for (const element of [entry.badge, entry.note]) {
			if (!element) continue;
			element.style.left = `${parseFloat(element.style.left) + dx}px`;
			element.style.top = `${parseFloat(element.style.top) + dy}px`;
		}
		// Carried past its room with its target (a button at the edge of a window that narrowed): its number is kept in,
		// and its label goes by the ink again, where a label would. One on what scrolls in a box goes where that goes.
		const room = roomOf(entry);
		if (room.open) return void clipInk(entry);
		if (entry.badge) {
			entry.badge.style.left = `${between(parseFloat(entry.badge.style.left), room.x + 12, room.x + room.width - 12)}px`;
			entry.badge.style.top = `${between(parseFloat(entry.badge.style.top), room.y + 12, room.y + room.height - 12)}px`;
			fitAnswer(entry, room);
		}
		const at = entry.note && { x: parseFloat(entry.note.style.left), y: parseFloat(entry.note.style.top) };
		const kept = at && keptIn(room, at, entry.note);
		const inked = entry.group?.childNodes.length && entry.group.style.display !== "none";
		if (kept && (kept.x !== at.x || kept.y !== at.y) && inked) placeNote(entry.note, labelSpot(entry.note, docBoxOf(entry.group), entry), room);
		clipInk(entry);
	};

	/**
	 * Keeps a mark on what it marks after the page moved. A freehand mark follows its anchor. A generated mark
	 * whose target kept its size is moved with it, label and all; it's drawn again only when the target changed
	 * size or left the page, and one whose target can't be found is looked for every couple of seconds at most.
	 */
	const follow = async (entry) => {
		if (entry.mark.stroke) {
			placeFreehand(entry);
			return;
		}
		if (!entry.mark.ink || entry.drawing) return;
		// Made on another page of the site than the one showing (see isElsewhere): not looked for on this one.
		if (sortByPage(entry)) return void applyVisibility(entry);
		const now = entry.failed ? null : liveBoxes(entry);
		if (now && sameSize(now.box, entry.drawnBox) && (!now.fromBox || sameSize(now.fromBox, entry.drawnFromBox))) {
			const dx = now.box.x - entry.drawnBox.x - entry.shift.x;
			const dy = now.box.y - entry.drawnBox.y - entry.shift.y;
			const together =
				!now.fromBox ||
				(near(now.fromBox.x - entry.drawnFromBox.x - entry.shift.x, dx) && near(now.fromBox.y - entry.drawnFromBox.y - entry.shift.y, dy));
			if (together) {
				if (!near(dx, 0) || !near(dy, 0)) nudge(entry, dx, dy);
				// Its target held still, but the boxes round it may not have (a panel grew, or moved).
				else clipInk(entry);
				return;
			}
		}
		if (entry.failed && performance.now() < (entry.retryAt ?? 0)) return;
		const drawn = await renderGenerated(entry.mark, { animate: false });
		if (!drawn.ok && state.marks.get(entry.mark.id) === entry) {
			entry.failed = true;
			entry.retryAt = performance.now() + 2_000;
			// What it marks isn't showing now (a menu closed again): its ink stays where it was, faint, till it does.
			entry.anchorHidden = Boolean(entry.group?.childNodes.length);
			applyVisibility(entry);
		}
	};

	/**
	 * Marks laid out again after the page moved: once it has held still a moment, and at least every LAYOUT_MOST while
	 * it keeps changing (a page streaming in, or growing as it's read), so they keep up with it. One layout at a time:
	 * a change while one runs asks for another after it.
	 */
	const LAYOUT_SETTLE = 120;
	const LAYOUT_MOST = 400;
	let layoutTimer = null;
	/** When the first change not laid out yet came. */
	let layoutAsked = 0;
	let layingOut = false;
	let layoutAgain = false;
	const layOut = async () => {
		layoutTimer = null;
		if (layingOut) {
			layoutAgain = true;
			return;
		}
		layingOut = true;
		layoutAsked = 0;
		try {
			// The page's bars, looked for once for all the marks.
			lookForBars();
			for (const entry of [...state.marks.values()]) {
				// One mark that can't be placed doesn't keep the rest where they were.
				await follow(entry).catch((error) => console.warn("ContextPen:", error));
				applyVisibility(entry);
			}
			placeHandles();
		} finally {
			layingOut = false;
		}
		if (layoutAgain) {
			layoutAgain = false;
			relayout();
		}
	};
	const relayout = () => {
		const now = performance.now();
		if (!layoutAsked) layoutAsked = now;
		clearTimeout(layoutTimer);
		layoutTimer = setTimeout(layOut, Math.max(0, Math.min(LAYOUT_SETTLE, layoutAsked + LAYOUT_MOST - now)));
	};
	addEventListener("resize", relayout);
	// A scroll moves the page and its ink together, except ink on what stays put (a sticky header) and on what
	// scrolls inside a box of its own: those follow their target, a frame at a time. On a page with bars (a sticky
	// header), what scrolls under one has its ink, number and note cut there, a frame at a time too.
	let scrollers = null;
	document.addEventListener(
		"scroll",
		(event) => {
			const scroller = event.target instanceof Element ? event.target : null;
			if (scrollers) {
				scrollers.add(scroller);
				return;
			}
			scrollers = new Set([scroller]);
			ownFrame(() => {
				const moved = [...scrollers].filter(Boolean);
				scrollers = null;
				// Bars before as well as now: a bar gone (a header that hides on the way down) lets go of what it cut.
				const before = bars.length > 0;
				const barred = barsScrolled().length > 0 || before;
				for (const entry of state.marks.values()) {
					const target = targetOf(entry);
					// On something still not showing (a closed menu in a sticky header): it stays where it was.
					if (entry.anchorHidden && !(target && showsAt(target, { visibilityProperty: true }))) continue;
					if (entry.pinned || (target && moved.some((box) => box.contains(target)))) follow(entry);
					else if (barred && nearBars(entry)) clipInk(entry);
				}
				placeHandles();
			});
		},
		{ capture: true, passive: true }
	);
	// The body as it grows and shrinks; a page that builds a new one (see keepLayer) has that one watched instead.
	const bodyWatch = new ResizeObserver(relayout);
	let watchedBody = null;
	const watchBody = () => {
		if (!document.body || document.body === watchedBody) return;
		bodyWatch.disconnect();
		watchedBody = document.body;
		bodyWatch.observe(watchedBody);
	};
	watchBody();
	document.fonts?.ready.then(relayout);

	// --- The layer kept on the page -------------------------------------------------------------------------------

	/** How long the layer has to stay on the page before a removal counts as a new one, not the page taking it again. */
	const LAYER_STAYED = 10_000;
	/** How many times in a row the page may take the layer off before it's left off. */
	const LAYER_TRIES = 8;
	let layerTaken = 0;
	let layerBackAt = -Infinity;
	let layerTimer = null;
	let watchedTop = null;
	const layerOff = () => !host.isConnected || !ink.isConnected;
	const putLayerBack = () => {
		layerTimer = null;
		if (!layerOff() || !document.documentElement) return;
		document.documentElement.append(ink, host);
		layerBackAt = performance.now();
		// A frame loads again when it's moved: each Send is ready when its frame next says so, not before.
		for (const { face } of sendFrames.values()) face.classList.remove("ready", "focus");
		// What the marks were on may have been built again with the page: each is looked for and placed afresh.
		watchBody();
		placeAgain();
		placeHeld();
	};
	/**
	 * A page that renders its whole document clears out of <html> and <body> what it didn't put there, when what the
	 * server sent doesn't match (React's recovery from a failed hydration; an older React builds a new <html>), and
	 * the layer goes with it: the dock, the ink, the marks list. The same elements are put back, so nothing they show
	 * is lost. A page that takes them off again at once isn't fought: twice they go straight back, then after a wait
	 * that doubles (from a quarter of a second up to eight seconds), and after LAYER_TRIES in a row the layer is left
	 * off until the page is loaded again. While it's off, the kit takes no key.
	 */
	const keepLayer = () => {
		const top = document.documentElement;
		if (top !== watchedTop) {
			if (watchedTop) layerWatch.disconnect();
			watchedTop = top;
			layerWatch.observe(document, { childList: true });
			if (top) layerWatch.observe(top, { childList: true });
		}
		if (!layerOff() || layerTimer !== null) return;
		layerTaken = performance.now() - layerBackAt < LAYER_STAYED ? layerTaken + 1 : 0;
		if (layerTaken >= LAYER_TRIES) {
			layerWatch.disconnect();
			console.warn("ContextPen: this page keeps taking ContextPen off it, so it's left off. Load the page again to mark it up.");
			return;
		}
		if (layerTaken < 2) putLayerBack();
		else layerTimer = setTimeout(putLayerBack, Math.min(250 * 2 ** (layerTaken - 2), 8_000));
	};
	const layerWatch = new MutationObserver(keepLayer);
	keepLayer();

	// --- A site that changes its page without loading it ----------------------------------------------------------

	/** Every mark sorted by the page showing (see sortByPage): those that go off it go at once, and the rest are placed. */
	const sortMarks = () => {
		let moved = false;
		for (const entry of state.marks.values()) {
			const was = Boolean(entry.elsewhere);
			if (sortByPage(entry, { read: true }) === was) continue;
			moved = true;
			if (entry.elsewhere) applyVisibility(entry);
		}
		if (moved) placeAgain();
	};
	/** How often the address is looked at, and the marks kept on this page by what they were made on are checked. */
	const PAGE_LOOK = 400;
	/**
	 * After the address changed, when the marks are sorted and placed again: a router changes the address and then
	 * renders, or the other way round, and what it shows may come in a while after. So a mark whose thing has just
	 * gone goes with it, and one whose page is back is found as soon as its thing is.
	 */
	const PAGE_SETTLES = [60, 150, 300, 600, 1_200, 2_500, 5_000];
	let pageSeen = pageNow();
	const pageMoved = () => {
		const now = pageNow();
		if (now === pageSeen) return;
		pageSeen = now;
		const settle = () => {
			sortMarks();
			placeAgain();
		};
		settle();
		for (const wait of PAGE_SETTLES) setTimeout(settle, wait);
	};
	if (!ON_HUB) {
		// The browser says so where it can (the Navigation API), and for Back and Forward and a # everywhere. A pushState
		// makes no event elsewhere, and the kit doesn't wrap the page's history to hear one: the address is looked at.
		window.navigation?.addEventListener?.("currententrychange", pageMoved);
		addEventListener("popstate", pageMoved);
		addEventListener("hashchange", pageMoved);
		setInterval(() => {
			pageMoved();
			sortMarks();
		}, PAGE_LOOK);
	}

	/** A mark from the hub: a new one drawn, a known one brought up to date. `fromHub` is false for Undo's own. */
	const upsert = async (mark, { fromHub = true } = {}) => {
		if (fromHub && forgotten.has(mark.id)) return;
		state.seq = Math.max(state.seq, Number(mark.n) || 0);
		const entry = state.marks.get(mark.id);
		if (entry) {
			if (fromHub) entry.stored = true;
			// While a change of this page's is on its way to the hub, the hub's copy can be older than it (an echo of what
			// it had, handled after the person's ⌘Z): the person's words, and where they sit, stay as they are here.
			const ownNewer = fromHub && mark.author === "person" && sending.has(mark.id);
			const noteChanged = !ownNewer && entry.mark.note !== mark.note;
			const renumbered = entry.mark.n !== mark.n;
			entry.mark = { ...entry.mark, ...mark, ...(ownNewer ? { note: entry.mark.note, stroke: entry.mark.stroke } : {}) };
			entry.badge?.classList.toggle("sent", mark.status === "sent");
			if (renumbered && entry.badge) entry.badge.textContent = String(mark.n);
			syncResolved(entry);
			if (noteChanged && mark.author === "person") {
				if (mark.note && !entry.note && !entry.quiet) entry.note = inkTextEl(entry);
				if (entry.note && mark.note) entry.note.querySelector(".said").textContent = mark.note;
				else if (entry.note) {
					// A note taken off elsewhere (another page of the board) leaves no empty ink here.
					entry.note.remove();
					entry.note = null;
				}
				if (entry.mark.stroke) placeFreehand(entry);
			}
			refreshTray();
			return;
		}
		if (mark.stroke) renderFreehand(mark).stored = fromHub;
		else if (mark.ink) {
			const fresh = { mark, group: null, badge: null, note: null, hits: [], shift: { x: 0, y: 0 }, stored: fromHub };
			state.marks.set(mark.id, fresh);
			if (onOtherPage(mark)) {
				// Made on another page of the site than the one showing: listed, and drawn once its own is (see follow).
				fresh.elsewhere = true;
				fresh.failed = true;
			} else {
				const drawn = await renderGenerated(mark, { animate: false });
				// What it marks isn't on the page (yet): kept, and looked for again later (see follow).
				if (!drawn.ok && state.marks.get(mark.id) === fresh) {
					fresh.failed = true;
					fresh.retryAt = performance.now() + 2_000;
				}
			}
		} else state.marks.set(mark.id, { mark, group: null, badge: null, note: null, hits: [], shift: { x: 0, y: 0 }, stored: fromHub, quiet: true });
		syncResolved(state.marks.get(mark.id));
		refreshTray();
	};

	// --- The line to the hub ---------------------------------------------------------------------------------------------------------

	/**
	 * What a notice offers to do, as the hub gives it ({ label, path, body }: a site's requests let through, say): a
	 * button that asks the hub for it, with the board's secret as every call has, and says how it went. Only the hub's
	 * own routes; anything else offers nothing.
	 */
	const noticeAction = (action) => {
		if (!action || typeof action.path !== "string" || !action.path.startsWith("/api/")) return null;
		const label = clean(action.label, 40);
		if (!label) return null;
		const body = action.body && typeof action.body === "object" ? action.body : {};
		const run = async () => {
			const answer = await post(action.path, body);
			if (answer.offline) return void toast("Can't reach the ContextPen hub");
			if (answer.refused) return void toast(`Couldn't ${label[0].toLowerCase()}${label.slice(1)}: ${reasonOf(answer)}`);
			// A hold lifted: the page's requests go again, but what it gave up on meanwhile only comes with a reload.
			if (typeof answer.cleared === "boolean") {
				toast(`${answer.cleared ? "Let through" : "That hold was over already"}: reload if part of the page didn't load`, { action: "Reload", run: () => location.reload() });
				return;
			}
			toast("Done");
		};
		return { action: label, run };
	};

	const handlers = {
		/** A word from the hub for the person (a site's requests held back, say), up long enough to read, and what to do. */
		notice: ({ text, action }) => {
			if (typeof text !== "string" || !text) return;
			const words = text.slice(0, 300);
			toast(words, { ...noticeAction(action), ms: Math.min(20_000, Math.max(5_000, words.length * 60)) });
		},
		/**
		 * Marks the hub handed to Claude's side that didn't reach Claude after all (its turn wouldn't take them, the
		 * message was dropped, the conversation ended first): they wait again, and a Send waiting on them is over.
		 */
		released: ({ ids }) => {
			const back = (Array.isArray(ids) ? ids : []).map((id) => state.marks.get(String(id))).filter((entry) => entry?.mark.author === "person");
			if (back.length === 0) return;
			for (const entry of back) {
				if (entry.mark.status !== "resolved") entry.mark.status = "pending";
				entry.badge?.classList.remove("sent");
			}
			clearTimeout(sendState.timer);
			sendState.busy = false;
			refreshTray();
			const one = back.length === 1;
			const what = `${one ? "Your mark" : `Your ${back.length} marks`} didn't reach Claude, so ${one ? "it's" : "they're"} waiting again`;
			const goes = one ? "it goes" : "they go";
			toast(sendsElsewhere() ? `${what}: ${goes} with your next message, or press Send in Claude Code` : `${what}: Send, or ${goes} with your next message`, { ms: 6_000 });
		},
		/** On every connect, the board's marks: those the hub lost while this page was away go, and marks made here meanwhile go to it. */
		hello: ({ board, marks, claude }) => {
			state.seq = Math.max(state.seq, Number(board?.seq) || 0);
			state.history = Number(board?.history) || 0;
			state.kind = board?.kind ?? null;
			// Who opened the board: Claude, or the page itself (which has no Send of its own; see pageMade).
			state.madeBy = board?.madeBy ?? state.madeBy ?? null;
			// Who presses Send here (see state.sendWay).
			if (!ON_HUB && typeof board?.send === "string") state.sendWay = board.send;
			// Whether it's in a project yet (one that isn't reaches no session; see NO_PROJECT).
			if (typeof board?.noProject === "boolean") state.noProject = board.noProject;
			state.page = typeof board?.page === "string" ? board.page : null;
			state.versions = Array.isArray(board?.versions) ? board.versions : [];
			syncVersions();
			handlers.claude(claude);
			refreshTray();
			// The hub's own word about its erasures starts afresh with each line to it.
			ownClears.clear();
			// What this page did while the hub was away comes first: its erasures, then its marks as they stand here.
			const erased = new Set(unsyncedClears);
			if (erased.size) {
				unsyncedClears.clear();
				for (const id of erased) ownClears.set(id, Date.now() + OWN_CLEAR_MS);
				post("/api/clear", { board: state.board, ids: [...erased] }).then((answer) => {
					if (answer.offline) for (const id of erased) unsyncedClears.add(id);
				});
			}
			const changedHere = new Set([...unsynced].filter((id) => state.marks.has(id)));
			for (const id of changedHere) sendMark(state.marks.get(id).mark);
			const known = new Set(marks.map((mark) => mark.id));
			for (const entry of [...state.marks.values()]) {
				if (known.has(entry.mark.id) || entry.drawing) continue;
				if (entry.stored) removeLocal(entry.mark.id, { fade: false });
				// One the hub refused waits for the person's Retry: sent again on every line, it would only be refused again.
				else if (entry.mark.author === "person" && !sending.has(entry.mark.id) && !entry.refused) sendMark(entry.mark);
			}
			for (const mark of marks.sort((a, b) => a.n - b.n)) if (!erased.has(mark.id) && !changedHere.has(mark.id)) upsert(mark);
		},
		mark: (mark) => upsert(mark),
		removed: ({ ids, by }) => {
			const now = Date.now();
			const echoes = by === "claude" ? [] : ids.filter((id) => (ownClears.get(id) ?? 0) > now && ownClears.delete(id));
			for (const id of ids) ownClears.delete(id);
			const others = ids.filter((id) => !echoes.includes(id));
			// What goes from the page goes into the board's history (this page counted its own already).
			state.history += others.filter((id) => state.marks.has(id)).length;
			if (by === "claude") claudeErase(others);
			else for (const id of others) removeLocal(id);
		},
		history: ({ count }) => {
			state.history = Number(count) || 0;
			refreshTray();
		},
		versions: ({ versions }) => {
			state.versions = Array.isArray(versions) ? versions : [];
			syncVersions();
		},
		/**
		 * Claude changed the page it made: it loads again, once that loses nothing of the person's (see workInHand).
		 * Meanwhile a toast says Claude changed it, with a Reload that doesn't wait.
		 */
		reload: () => {
			if (viewingOlder()) {
				state.newerVersion = true;
				return void syncVersions();
			}
			// A page that takes changes in place (the shader view compiles the new source) does so.
			if (state.onReload) return void state.onReload();
			// Already waiting: the change that just came loads with the one before.
			if (reloadWaiting) return;
			const settle = () => {
				if (!workInHand()) return reloadNow();
				if (!reloadWaiting) {
					reloadWaiting = true;
					toast("Claude changed the page", { action: "Reload", run: reloadNow, sticky: true });
				}
				setTimeout(settle, 400);
			};
			settle();
		},
		sent: ({ ids, via }) => {
			for (const id of ids) {
				const entry = state.marks.get(id);
				if (!entry) continue;
				entry.mark.status = "sent";
				entry.badge?.classList.add("sent");
			}
			clearTimeout(sendState.timer);
			sendState.busy = false;
			refreshTray();
			const what = ids.length === 1 ? "Your mark" : `Your ${ids.length} marks`;
			toast(via === "send" ? `${what} went to Claude` : `${what} went to Claude with your message`);
			swingOrbit(presence.querySelector(".cp-orbit"));
		},
		claude: (claude) => {
			state.claude = { listening: Boolean(claude?.listening), working: Boolean(claude?.working) };
			// A board given its project since (on the home page) hears so here.
			if (typeof claude?.noProject === "boolean") state.noProject = claude.noProject;
			syncPresence();
			refreshTray();
		},
		/** The hub forgot the board: nothing marked here reaches Claude now (see boardForgotten). */
		forgotten: () => boardForgotten(),
		command: async ({ id, cmd }) => {
			let result;
			try {
				result = await runCommand(cmd);
			} catch (error) {
				result = { ok: false, error: String(error?.message ?? error) };
			}
			// What the command does once it's answered (loading the page again), so the answer isn't cut off.
			const after = typeof result?.after === "function" ? result.after : null;
			if (after) delete result.after;
			await post("/api/result", { id, result });
			after?.();
		},
	};

	const dispatch = (event, data) => {
		try {
			handlers[event]?.(data);
		} catch (error) {
			console.warn("ContextPen:", error);
		}
	};

	/**
	 * The banner over the dock, for what keeps the page from Claude: the hub away for a few seconds (`away`), or a
	 * board it wouldn't open for this page (`refused`, its words). A forgotten board says so in the dock instead.
	 */
	const banner = { away: false, refused: null };
	const OFFLINE_HTML = offline.innerHTML;
	const syncBanner = () => {
		const refused = state.forgotten ? null : banner.refused;
		const away = !state.forgotten && !refused && banner.away && !state.connected;
		if (refused) offline.textContent = `ContextPen couldn't open a board for this page: ${refused}`;
		else if (away && offline.innerHTML !== OFFLINE_HTML) offline.innerHTML = OFFLINE_HTML;
		offline.hidden = !refused && !away;
	};
	let offlineTimer = null;
	/**
	 * Arms the banner that says the hub is away: once each time the line goes (or the page starts and finds no hub).
	 * The page trying again meanwhile, however often, doesn't put it off.
	 */
	const armOffline = (ms) => {
		if (offlineTimer !== null || state.connected || state.forgotten) return;
		offlineTimer = setTimeout(() => {
			banner.away = true;
			syncBanner();
		}, ms);
	};
	const setConnected = (connected) => {
		const was = state.connected;
		state.connected = connected;
		if (connected) {
			clearTimeout(offlineTimer);
			offlineTimer = null;
			banner.away = false;
			toldOffline = false;
		} else {
			state.claude = { listening: false, working: false };
			if (was) armOffline(4_000);
		}
		syncBanner();
		syncPresence();
	};

	/** The hub has forgotten this page's board when a call about the board itself answers 404 (see boardForgotten). */
	const boardGone = (answer, board) => {
		if (!answer?.refused || answer.httpStatus !== 404 || !board || board !== state.board) return false;
		boardForgotten();
		return true;
	};
	/**
	 * The hub has forgotten this page's board (`contextpen forget`, or it was cleared away while the page was away),
	 * so nothing marked here reaches Claude. The page stops trying to reach it, quietly: the dock says so in place of
	 * its tools, the page has its keys back, and loading it again starts a new board where the page makes one.
	 */
	const boardForgotten = () => {
		if (state.forgotten) return;
		state.forgotten = true;
		clearTimeout(retryTimer);
		const line = socket;
		socket = null;
		line?.close();
		events?.close();
		events = null;
		closeEditor(false);
		unpick();
		hideReading();
		toggleKeys(false);
		toggleRecordMenu(false);
		if (holder.held()) {
			holder.release();
			syncHeld();
		}
		// A recording under way can't be kept now: it stops.
		if (recording) stopRecording();
		state.holding = false;
		setTool("pointer");
		state.trayOpen = false;
		clearTimeout(sendState.timer);
		sendState.busy = false;
		dock.classList.add("forgotten");
		const gone = dock.querySelector(".gone");
		gone.querySelector(".words").textContent = forgottenWords();
		// Reload only where loading again starts a new board; elsewhere it would find nothing.
		gone.querySelector("button").hidden = !reloadStartsAnew();
		gone.hidden = false;
		setConnected(false);
		refreshTray();
	};
	/**
	 * Whether the board is still the hub's, asked when the line to it won't open: a hub that's away and one that has
	 * forgotten the board both turn the line down, and a plain call tells them apart.
	 */
	const probeBoard = () => {
		const board = state.board;
		if (!board || state.forgotten) return;
		post(`/api/boards/${board}`, {}, "PATCH").then((answer) => boardGone(answer, board));
	};

	/**
	 * The page's line to its board. A WebSocket: server-sent events each held one of the six connections a
	 * browser keeps to the hub, so a few open pages stalled every post. Events where a socket won't open; a
	 * socket that has opened once can, so when it drops (the hub restarting, the laptop asleep) it's tried
	 * again, less often the longer the hub is away.
	 */
	let socketFailures = 0;
	let socketWorked = false;
	let socket = null;
	let events = null;
	let retryTimer = null;
	const listen = () => {
		clearTimeout(retryTimer);
		if (socket || state.forgotten) return;
		if (typeof WebSocket !== "function" || (!socketWorked && socketFailures >= 3)) {
			listenWithEvents();
			return;
		}
		let opened = false;
		socket = new WebSocket(`${HUB.replace(/^http/, "ws")}/ws?board=${encodeURIComponent(state.board)}${secretParam()}`);
		socket.addEventListener("open", () => {
			opened = true;
			socketWorked = true;
			socketFailures = 0;
			setConnected(true);
		});
		socket.addEventListener("message", (message) => {
			let parsed = null;
			try {
				parsed = JSON.parse(message.data);
			} catch {
				return;
			}
			dispatch(parsed.event, parsed.data);
		});
		socket.addEventListener("close", () => {
			socket = null;
			setConnected(false);
			if (state.forgotten) return;
			if (!opened) {
				socketFailures += 1;
				probeBoard();
			}
			retryTimer = setTimeout(listen, opened ? 600 : Math.min(1_500 * 2 ** Math.max(0, socketFailures - 1), 15_000));
		});
	};
	// A page coming back into view doesn't wait on a throttled timer for its line.
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden && !socket && state.board && !state.forgotten && (socketWorked || socketFailures < 3)) listen();
	});

	const listenWithEvents = () => {
		if (events || state.forgotten) return;
		const line = new EventSource(`${HUB}/events?board=${state.board}${secretParam()}`);
		events = line;
		for (const name of Object.keys(handlers)) line.addEventListener(name, (event) => dispatch(name, JSON.parse(event.data)));
		line.onopen = () => setConnected(true);
		line.onerror = () => {
			setConnected(false);
			// Turned down for good (the hub answered, but not with the line): it may have forgotten the board.
			if (line.readyState === EventSource.CLOSED) probeBoard();
		};
	};

	/** How many times in a row no board was opened for this page (no hub, or one that refused): asked less often each time. */
	let createTries = 0;
	const connect = async () => {
		if (state.forgotten) return;
		// A hub that never answers: the page says so after a few seconds, and what to do.
		armOffline(5_000);
		if (!state.board) {
			const created = await post("/api/boards", {
				url: location.href,
				title: document.title,
				cwd: SCRIPT.searchParams.get("cwd"),
			});
			if (!created.id) {
				createTries += 1;
				// Turned down (not a page the hub opens a board for, say): the page says why, rather than nothing. A hub
				// that's away may be back any moment; one that refused won't change its mind soon.
				banner.refused = created.refused ? reasonOf(created) : null;
				syncBanner();
				setTimeout(connect, created.refused ? Math.min(3_000 * 2 ** (createTries - 1), 60_000) : Math.min(3_000 * 1.5 ** (createTries - 1), 15_000));
				return;
			}
			createTries = 0;
			banner.refused = null;
			state.board = created.id;
			state.secret = created.secret ?? state.secret;
			state.madeBy = created.madeBy ?? null;
			if (!ON_HUB && typeof created.send === "string") state.sendWay = created.send;
			if (typeof created.noProject === "boolean") state.noProject = created.noProject;
			syncBanner();
			syncPresence();
			refreshTray();
		} else {
			const board = state.board;
			post(`/api/boards/${board}`, { title: document.title || undefined, page: location.href }, "PATCH").then((answer) => {
				// A board in the page's address the hub doesn't have (forgotten while the page was closed): said in the dock.
				if (boardGone(answer, board) || !answer.id) return;
				if (typeof answer.noProject === "boolean") state.noProject = answer.noProject;
				state.madeBy = answer.madeBy ?? state.madeBy;
				if (!ON_HUB && typeof answer.send === "string") state.sendWay = answer.send;
				syncPresence();
				refreshTray();
			});
		}
		listen();
	};

	// --- Dropping a file on the page to open it ---------------------------------------------------------------------

	const dropZone = root.querySelector(".drop");
	let dragDepth = 0;
	let dragTimer = null;
	const carriesFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
	/** A file field, a text box or text being typed under the drag: a drop there is the field's. */
	const overField = (event) => event.composedPath().some((node) => node instanceof HTMLElement && (node.isContentEditable || node.matches?.("input, textarea")));
	/** The overlay goes, however the drag ended: dropped (on the page's own dropzone too), or gone from the window. */
	const endDrag = () => {
		dragDepth = 0;
		clearTimeout(dragTimer);
		dropZone.classList.remove("on");
	};
	addEventListener("dragenter", (event) => {
		if (carriesFiles(event)) dragDepth += 1;
	});
	addEventListener("dragover", (event) => {
		if (!carriesFiles(event)) return;
		// A drag over the page says so again every moment: once it stops, the drag has gone without a word.
		clearTimeout(dragTimer);
		dragTimer = setTimeout(endDrag, 800);
		dragDepth = Math.max(dragDepth, 1);
		// The page's own dropzone took it (it prevented the default), or a field is under it: the drop is theirs, and
		// the overlay doesn't promise otherwise. It's back on the next moment over the rest of the page.
		const theirs = event.defaultPrevented;
		dropZone.classList.toggle("on", !theirs && !overField(event));
		if (theirs) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	});
	addEventListener("dragleave", (event) => {
		if (!carriesFiles(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		// Out of the window: nothing on the page is entered next.
		const out = event.relatedTarget === null && (event.clientX <= 0 || event.clientY <= 0 || event.clientX >= innerWidth || event.clientY >= innerHeight);
		if (dragDepth === 0 || out) endDrag();
	});
	addEventListener("dragend", endDrag);
	addEventListener("blur", endDrag);
	addEventListener("drop", (event) => {
		if (!carriesFiles(event)) return;
		endDrag();
		// A drop the page took for itself (its own dropzone, a file field, text being typed) is the page's.
		if (event.defaultPrevented || overField(event)) return;
		event.preventDefault();
		const file = event.dataTransfer.files?.[0];
		if (file) openDropped(file);
	});

	/** Sends a dropped file to the hub, which keeps it and opens it in the viewer, in this page's project. */
	const openDropped = (file) => {
		if (!/^(video|audio|image)\//.test(file.type) && !/\.(mp4|m4v|mov|webm|mp3|m4a|wav|aac|ogg|png|jpe?g|webp|gif|frag|glsl|fsh|glb|obj|stl)$/i.test(file.name)) {
			toast("ContextPen opens video, sound, pictures, shaders and 3D models (.glb)");
			return;
		}
		const request = new XMLHttpRequest();
		request.open("POST", `${HUB}/api/upload?board=${encodeURIComponent(state.board ?? "")}&name=${encodeURIComponent(file.name)}`);
		request.setRequestHeader("content-type", file.type || "application/octet-stream");
		if (state.secret) request.setRequestHeader("x-contextpen-secret", state.secret);
		request.upload.addEventListener("progress", (event) => {
			if (event.lengthComputable) toast(`Opening ${file.name}… ${Math.round((event.loaded / event.total) * 100)}%`);
		});
		request.addEventListener("load", () => {
			let answer = {};
			try {
				answer = JSON.parse(request.responseText);
			} catch {
				answer = {};
			}
			if (request.status !== 200 || !answer.id) {
				toast(answer.error ?? "Couldn't open that file");
				return;
			}
			// On the hub's own pages it opens in place; on the person's own page, beside it, so the page keeps its state.
			if (location.origin === HUB) location.href = answer.open ?? `${HUB}/view?board=${answer.id}`;
			else if (!window.open(answer.open ?? `${HUB}/view?board=${answer.id}`, "_blank")) toast("Allow pop-ups to open the dropped file");
		});
		request.addEventListener("error", () => toast("Couldn't reach the ContextPen hub"));
		toast(`Opening ${file.name}…`);
		request.send(file);
	};

	// --- Holding a state: the hover or focus the pen would take away ----------------------------------------------------

	const holder = createHold({ host, isOurs: (node) => isOurs(node) || node?.getRootNode?.() === root });
	const heldPill = root.querySelector(".held-pill");
	let lastPointer = null;
	addEventListener("pointermove", (event) => (lastPointer = { x: event.clientX, y: event.clientY }), { capture: true, passive: true });
	/** What's held, named as a mark names it: the control the pointer was on, not the word inside it. */
	const heldName = () => {
		const held = holder.held();
		const element = held?.hover ?? held?.focus;
		if (!element) return null;
		const control = element.closest(INTERACTIVE);
		if (control) return describe(control).human;
		// A menu's title, say: the words that are its own, not those of what opens under it.
		const own = clean([...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.data).join(" "), 40);
		return own ? `"${own}"` : describe(element).human;
	};
	/**
	 * Whether a hold found no style of a state to hold: the page has no hover or focus rules it could copy (see
	 * states.js). All it holds then is what the page's scripts show, as they aren't told the pointer left.
	 */
	const heldNoStyle = (held) => held?.copies === 0;
	const heldWords = () => {
		const held = holder.held();
		if (!held) return null;
		const states = [held.hover ? "hovered" : null, held.focus ? "focused" : null].filter(Boolean).join(" and ");
		const rules = held.rules.map((rule) => `${rule.selector} in ${rule.file}`).join("; ");
		const styled = rules ? ` (styled then by ${rules})` : heldNoStyle(held) ? ` (the page has no ${heldStates(held, "or")} style to hold: only what its scripts show was kept)` : "";
		return {
			reading: `, with ${heldName()} held ${states}`,
			context: `, with ${heldName()} held ${states}${styled}`,
		};
	};
	/** What a hold holds, in words: "hover", "focus", or "hover and focus" (`or`, for what it has none of). */
	const heldStates = (held, joint = "and") => [held.hover ? "hover" : null, held.focus ? "focus" : null].filter(Boolean).join(` ${joint} `);
	const syncHeld = () => {
		const held = holder.held();
		heldPill.hidden = !held;
		if (held) {
			const words = heldPill.querySelector(".words");
			const paused = held.paused.length ? " · motion paused" : "";
			// Nothing in the page's styles to hold: said so, rather than that it holds what's back at rest.
			if (heldNoStyle(held)) {
				const leaving = [held.hover ? "the pointer" : null, held.focus ? "the focus" : null].filter(Boolean).join(" or ");
				words.textContent = `No ${heldStates(held, "or")} style to hold on ${heldName()}${paused}`;
				words.title = `The page has no ${heldStates(held, "or")} style ContextPen can read, so no style is held. The page isn't told ${leaving} left, so what its scripts show stays.`;
			} else {
				words.textContent = `Holding the ${heldStates(held)} of ${heldName()}${paused}`;
				words.title = words.textContent;
			}
		}
		// On a page that keeps F for itself (see claimKeys), only the button lets go.
		heldPill.querySelector("button").textContent = claimedKey("f") ? "Let go" : "Let go (F)";
		placeHeld();
	};
	/**
	 * The pill that says what's held, just above the dock and centred on it, in the window. What else shows over the
	 * dock (Claude's line, the marks list, the keys, the banner) moves up by its height while it shows, so nothing
	 * covers it and it covers nothing.
	 */
	const placeHeld = () => {
		const room = heldPill.hidden ? 0 : heldPill.offsetHeight + 8;
		host.style.setProperty("--held-room", `${room}px`);
		if (heldPill.hidden) return;
		const box = dock.getBoundingClientRect();
		const width = heldPill.offsetWidth;
		heldPill.style.left = `${Math.max(14, Math.min(box.left + box.width / 2 - width / 2, seenBounds().width - 14 - width))}px`;
		heldPill.style.top = `${box.top - 8 - heldPill.offsetHeight}px`;
		heldPill.style.bottom = "auto";
	};
	addEventListener("resize", placeHeld);
	new ResizeObserver(placeHeld).observe(dock);
	/**
	 * Holding a state or letting it go shows or hides what marks are on (a menu): every mark is placed again, those
	 * still being looked for too, and is faint while what it's on is away.
	 */
	const placeAgain = () => {
		for (const entry of state.marks.values()) entry.retryAt = 0;
		relayout();
	};
	const toggleHold = () => {
		const was = holder.held();
		if (was) {
			holder.release();
			syncHeld();
			placeAgain();
			// Said, so a "Held" still showing doesn't say otherwise.
			toast(`Let go of the ${heldStates(was)}`);
			return;
		}
		const under = lastPointer ? topElementAt(lastPointer) : null;
		const active = document.activeElement;
		const focus = active && active !== document.body && !isOurs(active) && active.getRootNode?.() === document ? active : null;
		if (!under && !focus) {
			toast("Point at something, then press F to hold its hover");
			return;
		}
		const held = holder.hold({ hover: under && under !== document.body ? under : null, focus });
		syncHeld();
		placeAgain();
		toast(heldNoStyle(held) ? `No ${heldStates(held, "or")} style to hold here: draw on it as it is · F lets go` : "Held: draw on it now · F lets go");
	};
	heldPill.querySelector("button").addEventListener("click", () => toggleHold());

	// --- Recording the page's motion --------------------------------------------------------------------------------

	/** A recording from the page's start, carried across its reload: { seconds, by, token, at }. */
	const RECORD_KEY = "contextpen-record";
	const START_SECONDS = 4;
	const MOST_SECONDS = 20;
	// The kit's own (its layer, its ink, and what animates in its shadow root) isn't the page's motion.
	const notThePage = (node) => isOurs(node) || node.getRootNode?.() === root;
	const recorder = createRecorder({ isOurs: notThePage, describe });
	// What's drawn in a canvas isn't in the page's layout: its pictures are filmed while recording.
	const canvasFilm = createCanvasFilm({
		isOurs: notThePage,
		// A canvas by its label, or by what it's in ("the canvas in the section …"), and by as short a selector as names it.
		// The kit's own selector stays with it as its path: a mark drawn on the canvas names it so, and then finds its film
		// and its three.js scene in the recording.
		describe: (canvas) => {
			const named = describe(canvas);
			return {
				...named,
				human: nameFor(canvas, { ...named, human: canvasName(canvas) }, describe),
				selector: shortSelector(canvas, named.selector),
				path: named.selector,
			};
		},
	});
	const recordButton = dock.querySelector('[data-action="record"]');
	const recordMenu = root.querySelector(".rec-menu");
	let recording = null;
	/** A recording stopped and on its way to the hub (its films, its sheets), until it's kept and its review is open. */
	let keeping = false;
	let review = null;
	/** "Record again": the recording it was, to compare the new one with. */
	let compareNext = null;

	// --- Claude's change to the page, loaded without losing the person's work ------------------------------------------

	/** A review open when the page loaded again for Claude's change, and what was written in it: { reviewId, draft, at }. */
	const REVIEW_KEY = "contextpen-review";
	let reloadWaiting = false;
	const reviewDraft = () => review?.element?.querySelector("form input") ?? null;
	/**
	 * Whether loading the page again now would lose something of the person's: a stroke or a note under way, a mark
	 * on its way to the hub, a recording (or one being kept), typing in the kit's own fields, words being typed in a
	 * field of the page's (the viewer's comment box, a form on a page Claude made), or a comment written in a review.
	 */
	const workInHand = () => {
		if (state.drawing || editor || root.querySelector(".editing") || sending.size) return true;
		if (recording || keeping || recorder.isRecording()) return true;
		const typedIn = (field) => field && (field.isContentEditable || field.tagName === "TEXTAREA" || (field.tagName === "INPUT" && TYPED.test(field.type)));
		if (typedIn(root.activeElement)) return true;
		const theirs = document.activeElement;
		if (theirs !== host && typedIn(theirs) && (theirs.isContentEditable ? theirs.textContent : theirs.value).trim()) return true;
		return Boolean(reviewDraft()?.value.trim());
	};
	/** Loads the page again. A review that's open opens again after, with what was being written in it. */
	const reloadNow = () => {
		if (review) {
			try {
				sessionStorage.setItem(REVIEW_KEY, JSON.stringify({ reviewId: review.id, draft: reviewDraft()?.value ?? "", at: Date.now() }));
			} catch {
				// Without session storage the review stays closed; the recording is kept at the hub all the same.
			}
		}
		location.reload();
	};
	/** The review that was open when the page loaded again for Claude's change, opened again as it was left. */
	const resumeReview = async () => {
		let kept = null;
		try {
			kept = JSON.parse(sessionStorage.getItem(REVIEW_KEY) ?? "null");
			sessionStorage.removeItem(REVIEW_KEY);
		} catch {
			kept = null;
		}
		if (typeof kept?.reviewId !== "string" || !(Date.now() - kept.at < 60_000)) return;
		for (let tries = 0; !state.board && tries < 50; tries += 1) await sleep(100);
		const opened = await openRecording(kept.reviewId);
		const input = opened?.element?.querySelector("form input");
		if (!input || typeof kept.draft !== "string" || !kept.draft) return;
		input.value = kept.draft;
		input.focus({ preventScroll: true });
	};

	const recordable = () => state.surfaces.length === 0 && !(location.origin === HUB && /^\/(view|model|canvas)$/.test(location.pathname));
	const syncRecordButton = () => {
		recordButton.hidden = !recordable();
		const on = recorder.isRecording();
		recordButton.classList.toggle("recording", on);
		recordButton.setAttribute("aria-pressed", String(on));
		recordButton.setAttribute("aria-label", on ? "Stop recording" : "Record");
		recordButton.title = on ? "Stop recording" : "Record the page's motion, then comment on it";
		const time = recordButton.querySelector(".rec-time");
		time.hidden = !on;
		if (on) time.textContent = `${Math.floor(recorder.elapsed() / 1000)} s`;
	};

	const toggleRecordMenu = (show = recordMenu.hidden) => {
		recordMenu.hidden = !show;
		if (!show) return;
		const box = recordButton.getBoundingClientRect();
		recordMenu.style.left = `${Math.max(8, Math.min(innerWidth - 268, box.left + box.width / 2 - 130))}px`;
		recordMenu.style.bottom = `${innerHeight - box.top + 8 + (heldPill.hidden ? 0 : heldPill.offsetHeight + 8)}px`;
		recordMenu.querySelector("button").focus({ preventScroll: true });
	};
	recordMenu.addEventListener("click", (event) => {
		const choice = event.target.closest?.("[data-record]")?.dataset.record;
		if (!choice) return;
		toggleRecordMenu(false);
		if (choice === "start") recordFromStart();
		else startRecording();
	});
	recordMenu.addEventListener("keydown", (event) => {
		event.stopPropagation();
		if (event.key === "Escape") {
			toggleRecordMenu(false);
			recordButton.focus({ preventScroll: true });
		}
	});
	addEventListener(
		"pointerdown",
		(event) => {
			if (!recordMenu.hidden && !event.composedPath().some((node) => node === recordMenu || node === recordButton)) toggleRecordMenu(false);
		},
		true
	);

	/** Records from now, for some seconds or until stopped. */
	const startRecording = ({ fromStart = false, seconds = MOST_SECONDS, by = "person", token = null } = {}) => {
		if (recorder.isRecording()) return false;
		review?.close();
		recorder.start({ fromStart });
		const t0 = fromStart ? 0 : performance.now();
		canvasFilm.start({ t0 });
		threeWatch.start({ t0 });
		// From the start, the seconds count from the page's load; at least a moment is recorded either way.
		const ends = Math.max(fromStart ? seconds * 1000 : performance.now() + seconds * 1000, performance.now() + 400);
		recording = { by, token, ticker: setInterval(() => (performance.now() >= ends ? stopRecording() : syncRecordButton()), 100) };
		syncRecordButton();
		if (by === "claude") toast("Claude is recording the page's motion");
		else if (!fromStart) toast("Recording: do what moves, then press Stop");
		return true;
	};

	/** Loads the page again, recording from its start: the kit picks it up as it loads (see resumeRecording). */
	const recordFromStart = ({ seconds = MOST_SECONDS, by = "person", token = null, versus = null, reload = true } = {}) => {
		try {
			sessionStorage.setItem(RECORD_KEY, JSON.stringify({ seconds, by, token, versus, at: Date.now() }));
		} catch {
			toast("This page can't be recorded from its start: record from now instead");
			return false;
		}
		if (reload) {
			toast("Loading the page again, to record it from its start…");
			setTimeout(() => location.reload(), 150);
		}
		return true;
	};

	const resumeRecording = () => {
		let pending = null;
		try {
			pending = JSON.parse(sessionStorage.getItem(RECORD_KEY) ?? "null");
			sessionStorage.removeItem(RECORD_KEY);
		} catch {
			pending = null;
		}
		// early.js's "getting ready" goes: the Record button says it's recording from here.
		for (const sign of document.querySelectorAll('style[data-contextpen="preparing"]')) sign.remove();
		if (!pending || !(Date.now() - pending.at < 60_000)) return;
		if (typeof pending.versus === "string") compareNext = pending.versus;
		const by = pending.by === "claude" ? "claude" : "person";
		startRecording({ fromStart: true, seconds: Number(pending.seconds) || START_SECONDS, by, token: pending.token ?? null });
		if (by === "person") toast("Recording from the page's start: do what moves, then press Stop");
	};

	/** Stops, keeps the recording at the hub, and opens it for the person to review (Claude reads it in words). */
	const stopRecording = async () => {
		if (!recording) return null;
		const { by, token, ticker } = recording;
		clearInterval(ticker);
		recording = null;
		// Until the hub has it and its review is open, Claude's change to the page waits to load (see workInHand).
		keeping = true;
		try {
			return await keepRecording(by, token);
		} catch (error) {
			if (by === "claude") recordingFailed(token, `something failed while keeping it (${clean(error?.message ?? error, 160)})`);
			throw error;
		} finally {
			keeping = false;
		}
	};
	/**
	 * Claude waits for the recording it asked for. When the page can't send it, the hub hears why at once, and
	 * `record` answers with the reason rather than when its wait runs out.
	 */
	const recordingFailed = (token, error, board = state.board) => {
		if (!token || !board) return;
		post("/api/recordings/failed", { board, token, error: clean(error, 300) || "the hub didn't take it" });
	};
	/**
	 * What Claude's recording may come to in one go, its words and its sheets inline: under what any hub takes, with
	 * room to spare.
	 */
	const RECORDING_BUDGET = 3.5 * 1024 * 1024;
	/** A JPEG made again at a lower quality: the same picture, smaller. Null where the browser can't. */
	const jpegAgain = async (dataUrl, quality) => {
		try {
			const bytes = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (char) => char.charCodeAt(0));
			const picture = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
			const canvas = document.createElement("canvas");
			canvas.width = picture.width;
			canvas.height = picture.height;
			canvas.getContext("2d").drawImage(picture, 0, 0);
			picture.close();
			return canvas.toDataURL("image/jpeg", quality);
		} catch {
			return null;
		}
	};
	/**
	 * Claude's sheets fitted to RECORDING_BUDGET with the trace's words: the largest are made again at a lower
	 * quality, and if that isn't enough the largest are left out. The words always go. What's left out is answered,
	 * to go after the recording through the sheet's own route.
	 */
	const fitSheets = async (sheets, trace) => {
		const words = new Blob([JSON.stringify(trace)]).size;
		const total = () => Object.values(sheets).reduce((sum, sheet) => sum + sheet.length, words);
		const largest = () => Object.keys(sheets).sort((a, b) => sheets[b].length - sheets[a].length);
		for (const quality of [0.7, 0.55]) {
			for (const id of largest()) {
				if (total() <= RECORDING_BUDGET) return {};
				const smaller = await jpegAgain(sheets[id], quality);
				if (smaller && smaller.length < sheets[id].length) sheets[id] = smaller;
			}
		}
		const later = {};
		for (const id of largest()) {
			if (total() <= RECORDING_BUDGET) break;
			later[id] = sheets[id];
			delete sheets[id];
		}
		return later;
	};
	const keepRecording = async (by, token) => {
		const done = recorder.stop();
		const films = await canvasFilm.stop();
		const scenes = threeWatch.stop();
		syncRecordButton();
		if (!done) {
			if (by === "claude") recordingFailed(token, "it had stopped recording already");
			return null;
		}
		// What moved in the page's three.js scenes, object by object, and the animation clips that played.
		if (scenes) done.trace.three = scenes;
		// The canvases filmed, and a sheet of each film's frames for Claude to look at.
		done.films = [];
		done.trace.films = [];
		const plans = [];
		for (const film of films) {
			const url = URL.createObjectURL(film.blob);
			const { times, every } = sheetTimes(film);
			const { canvas, blob, ...kept } = film;
			done.trace.films.push({ ...kept, sheetEvery: every, sheetFrames: times.length });
			done.films.push({ ...kept, canvas, blob, url });
			plans.push({ id: film.id, url, startAt: film.startAt, times, title: `${film.name} · ${(film.startAt / 1000).toFixed(2)}–${(film.endAt / 1000).toFixed(2)} s of the recording, every ${(every / 1000).toFixed(2)} s` });
		}
		// A film's URL holds its frames in memory until it's let go: once its sheet is made, and the review that plays it
		// has closed.
		const letGo = () => {
			for (const plan of plans) URL.revokeObjectURL(plan.url);
		};
		const sheetOf = (plan) => filmPicture(plan).catch(() => null);
		// Claude's recording answers with its sheets in the words, so they're made first; the person's opens at once,
		// and its sheets follow.
		const sheets = {};
		let later = {};
		if (by === "claude") {
			if (plans.length) toast("Keeping the recording…");
			for (const plan of plans) {
				const sheet = await sheetOf(plan);
				if (sheet) sheets[plan.id] = sheet;
			}
			letGo();
			later = await fitSheets(sheets, done.trace);
		}
		// The board may still be on its way: a page of the person's own makes it as it loads.
		for (let tries = 0; !state.board && tries < 50; tries += 1) await sleep(100);
		const board = state.board;
		const answer = await post("/api/recordings", { board, trace: done.trace, sheets, ...(token ? { token } : {}) });
		if (!answer.id) {
			if (by !== "claude") letGo();
			// A board the hub has forgotten says so in the dock (and the hub tells Claude itself).
			if (boardGone(answer, board) || state.forgotten) return null;
			if (by === "claude") recordingFailed(token, answer.offline ? "the ContextPen hub couldn't be reached" : (answer.error ?? `the hub answered ${answer.httpStatus}`), board);
			toast(answer.offline ? "Can't reach the ContextPen hub: the recording wasn't kept" : (answer.error ?? "Couldn't keep the recording"));
			return null;
		}
		// The films themselves, for reviewing later: kept beside the recording. On their way, only the requests hold them.
		for (const film of done.films) {
			fetch(`${HUB}/api/recordings/${answer.id}/film/${film.id}`, { method: "POST", headers: { "content-type": film.type.split(";")[0], ...secretHeaders() }, body: film.blob }).catch(() => {});
			film.blob = null;
		}
		if (by === "claude") {
			// Sheets left out to fit go after, beside the recording: a later read of it has them.
			for (const [id, image] of Object.entries(later)) post(`/api/recordings/${answer.id}/sheet/${id}`, { image });
			toast("Recorded for Claude");
		} else {
			const versus = compareNext;
			compareNext = null;
			const sheetsMade = (async () => {
				for (const plan of plans) {
					const sheet = await sheetOf(plan);
					if (sheet) await post(`/api/recordings/${answer.id}/sheet/${plan.id}`, { image: sheet });
				}
			})();
			let reviewClosed = null;
			const closed = new Promise((resolve) => {
				reviewClosed = resolve;
			});
			Promise.all([sheetsMade, closed]).then(letGo);
			let opened = null;
			try {
				opened = await openRecording(answer.id, done, { versus, onClose: reviewClosed });
			} finally {
				if (!opened) reviewClosed();
			}
		}
		return answer.id;
	};

	/** Claude's `record`: from now, or from the page's start (it loads again; the recording goes when it's done). */
	const recordForClaude = (cmd) => {
		if (!recordable()) return { ok: false, error: "This page shows its own motion (a video, a 3D model): there's nothing to record." };
		if (recorder.isRecording()) return { ok: false, error: "The page is recording already. Try again in a few seconds." };
		const seconds = Math.min(Math.max(Number(cmd.seconds) || 3, 0.5), 10);
		if (cmd.reload) {
			if (!recordFromStart({ seconds, by: "claude", token: cmd.token, reload: false })) return { ok: false, error: "The page can't keep a recording across loading again: record without reload." };
			return { ok: true, reloading: true, after: () => location.reload() };
		}
		startRecording({ seconds, by: "claude", token: cmd.token });
		return { ok: true };
	};

	const safeQuery = (selector) => {
		try {
			return document.querySelector(selector);
		} catch {
			return null;
		}
	};
	/** A recording made earlier (or in another page): its elements found again by their selectors, to replay on. */
	const liveOf = (trace) => {
		const elements = new Map((trace.elements ?? []).map((element) => [element.id, safeQuery(element.selector)]));
		return { animations: trace.animations.map((animation) => ({ element: elements.get(animation.element) ?? null })), elements };
	};
	/**
	 * Opens a review, or says it couldn't. One that fails to open has given the page back as it failed (see
	 * openReview), so the page is as it was: not held still behind a panel that isn't there.
	 */
	const reviewOrSay = (openReview, options) => {
		try {
			return openReview(options);
		} catch (error) {
			console.warn("ContextPen:", error);
			toast("Couldn't open that recording: the page is as it was. Record again to review it.");
			return null;
		}
	};

	/**
	 * Opens a recording for review, at a moment if asked; `done` is one just made here, with its live elements.
	 * `onClose` hears when that review closes.
	 */
	const openRecording = async (id, done = null, { at, versus = null, onClose = null } = {}) => {
		if (review?.id === id) {
			if (at !== undefined) review.seek(at);
			return review;
		}
		let trace = done?.trace;
		if (!trace) {
			const kept = await fetch(`${HUB}/api/recordings/${id}`, { headers: secretHeaders() }).then(
				(response) => (response.ok ? response.json() : null),
				() => null
			);
			trace = kept?.trace;
		}
		if (!trace) {
			toast("That recording is gone");
			return null;
		}
		const { openReview, REVIEW_STYLE } = await import("./recording-review.js");
		if (!root.querySelector("style[data-review]")) {
			const style = document.createElement("style");
			style.dataset.review = "";
			style.textContent = REVIEW_STYLE;
			root.append(style);
		}
		review?.close();
		const fetched = (path) =>
			fetch(`${HUB}${path}`, { headers: secretHeaders() }).then(
				(response) => (response.ok ? response.json() : null),
				() => null
			);
		const opened = reviewOrSay(openReview, {
			root,
			id,
			trace,
			// One made here has its elements; one kept is read first (what's sound of it), then they're found for it.
			live: done?.live ?? liveOf,
			films: done?.films ?? null,
			versus,
			kit: {
				addMark,
				send: sendNow,
				toast,
				marks: () => [...state.marks.values()],
				setMoment: (fn) => {
					state.moment = fn;
				},
				recordings: () => fetched(`/api/recordings?board=${encodeURIComponent(state.board)}`).then((answer) => answer?.recordings ?? []),
				recording: (other) => fetched(`/api/recordings/${encodeURIComponent(other)}`),
				// A canvas's film, from the hub, as a URL to play; and a picture made from it, as a mark's frame.
				filmUrl: (canvasId) =>
					fetch(`${HUB}/api/recordings/${id}/film/${canvasId}`, { headers: secretHeaders() })
						.then((response) => (response.ok ? response.blob() : null))
						.then((blob) => (blob ? URL.createObjectURL(blob) : null))
						.catch(() => null),
				frame: (markId, image, strip) => post("/api/frames", { mark: markId, image, ...(strip ? { strip } : {}) }),
				// What shows behind the page's canvases, for a strip of those stacked.
				background: pageBackground,
				// Where a film shows over its canvas: just under the ink, so strokes stay on top.
				filmLayer: (node) => ink.parentNode?.insertBefore(node, ink),
				// A canvas made see-through for its film shown in its place, and shown again: meanwhile it counts as showing.
				cover: (canvas, on) => {
					if (!(canvas instanceof HTMLCanvasElement)) return;
					if (on) filmCovered.add(canvas);
					else filmCovered.delete(canvas);
				},
				// What's the kit's own, and not the page's: what the review leaves running while it holds the page still.
				isOurs: notThePage,
				// What the page says of its canvases: one that keeps its keys (keys: false) keeps the review's from it too.
				canvasHook,
			},
			// Recorded again as the recording being reviewed was: from the page's start (it loads again), or from now.
			onRecordAgain: () => {
				compareNext = id;
				if (trace.fromStart) recordFromStart({ versus: id });
				else startRecording();
			},
			onClose: () => {
				if (review?.id === id) review = null;
				syncKeys();
				onClose?.();
			},
		});
		if (!opened) {
			syncKeys();
			return null;
		}
		review = { ...opened, id };
		// Its keys are on the keys card while it's open.
		syncKeys();
		if (at !== undefined) opened.seek(at);
		return review;
	};

	/**
	 * A site shown without its scripts (through the hub's /proxy) shows what they'd have shown in the end: what a
	 * motion library sent at its first frame, to fade in once the page ran (an inline opacity of 0), and what waits
	 * for a scroll library to add its class (AOS). A screen-wide overlay left see-through stays as it is.
	 */
	const settleScriptless = () => {
		if (location.origin !== HUB || location.pathname !== "/proxy") return 0;
		let settled = 0;
		for (const element of document.querySelectorAll('[style*="opacity"]')) {
			if (isOurs(element) || element.style.opacity === "" || Number(element.style.opacity) > 0.01) continue;
			const box = element.getBoundingClientRect();
			if (!box.width || !box.height) continue;
			const overlay = getComputedStyle(element).position === "fixed" && box.width * box.height > innerWidth * innerHeight * 0.5;
			if (overlay) continue;
			element.style.setProperty("opacity", "1");
			settled += 1;
		}
		for (const element of document.querySelectorAll("[data-aos]")) {
			element.classList.add("aos-animate");
			settled += 1;
		}
		return settled;
	};
	settleScriptless();

	syncTools();
	syncPresence();
	refreshTray();
	syncRecordButton();
	connect();
	resumeRecording();
	if (!recorder.isRecording()) resumeReview();

	const api = {
		hub: HUB,
		colors: COLORS,
		state,
		/** Lets a part of the page (a video, a timeline) read strokes and targets its own way. */
		registerSurface: (element, handler) => {
			state.surfaces.push({ element, handler });
			// A page with a surface of its own (a video, a 3D model) shows its own motion: it has no Record.
			syncRecordButton();
			// Marks that came before the surface could place them (a moment of a video) get another go.
			for (const entry of state.marks.values()) entry.retryAt = 0;
			relayout();
		},
		/** Answers a command type for this page, ahead of the kit's own. */
		onCommand: (type, fn) => state.handlers.set(type, fn),
		/**
		 * Keys the page keeps for itself: the kit leaves them alone, neither acting on them nor stopping them, and its
		 * keys card leaves out those always kept. A list of keys (["f", "g"]), each kept when it's pressed alone; or a
		 * test of a key's event, for keys the page wants only at times (a comment box waiting for its first letter) or
		 * for a chord of its own (an editor's ⌘Z). Esc stays the kit's as well: it puts a tool down, and the page still
		 * hears it.
		 */
		claimKeys: (test) => {
			if (typeof test === "function") claims.push(test);
			else if (test !== null && test !== undefined) claims.push(new Set([test].flat().map((key) => String(key).toLowerCase())));
			syncKeys();
			syncHeld();
		},
		/**
		 * A group of the page's own keys on the keys card (?), above the kit's: a title, and rows of [keys, words], the
		 * keys as "<kbd>F</kbd>" or "drag". The same title again brings that group up to date.
		 */
		addKeys: (title, rows) => {
			if (!Array.isArray(rows)) return;
			const name = clean(title, 60) || "This page";
			const group = keyGroup(name, rows);
			const before = pageKeys.get(name);
			if (before) before.replaceWith(group);
			else keyGroups.append(group);
			pageKeys.set(name, group);
			syncKeys();
		},
		/** Takes the hub's "it changed" in place, instead of the page loading again. */
		onReload: (fn) => {
			state.onReload = fn;
		},
		/** Which marks show right now (a frame's marks only near their moment). */
		setVisibility: (fn) => {
			state.isVisible = fn;
			for (const entry of state.marks.values()) applyVisibility(entry);
		},
		relayout,
		addMark,
		editNote,
		removeMark,
		/** A mark's menu (Send, Note, Erase), as clicking its number opens it. */
		menu: (id) => {
			const entry = state.marks.get(id);
			if (entry) showReading(entry, { menu: true });
		},
		clearAll,
		undo,
		reveal: revealMark,
		pick,
		send: sendNow,
		toast,
		say,
		describe,
		outline,
		readStroke,
		/** For tests: a stroke as if drawn with a tool, in page coordinates. */
		stroke: (points, tool = "pen", { square = false } = {}) => {
			const drawing = { tool, points, group: svg("g"), seed: 7, pressure: false, square };
			const read = finishStroke(drawing);
			if (!read) return null;
			const isShape = tool === "box" || tool === "arrow";
			const shape = isShape ? shapeOf(tool, read.points, 7) : null;
			const mark = addPersonMark(read.found, { tool, points: read.points, pieces: isShape ? [] : shapePieces(tool, read.points, 7, false), shape });
			afterSent(mark, read.found.afterMark);
			if (isShape) pick(mark.id);
			return mark;
		},
		/** For tests: the eraser dragged through page points. */
		erase: (points) => {
			const drawing = { tool: "eraser", points, group: svg("g"), erased: new Set() };
			for (const point of points) eraseAt(drawing, point);
			finishErase(drawing);
			return [...drawing.erased];
		},
		draw: claudeDraw,
		record: startRecording,
		stopRecording,
		/** Holds the hover of an element (and the focus, if it has it), as F does over it; null lets go. */
		hold: (element) => {
			if (!element) {
				holder.release();
				syncHeld();
				placeAgain();
				return null;
			}
			const held = holder.hold({ hover: element, focus: document.activeElement === element ? element : null });
			syncHeld();
			placeAgain();
			return held;
		},
		openRecording,
	};
	window.__contextpen = api;
	return api;
}

const ICON = (body) =>
	`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICONS = {
	pointer: ICON('<path d="M6 3l13 7.5-5.6 1.7L11 18z"/>'),
	pen: ICON('<path d="M14.5 4.5l5 5L9 20H4v-5z"/><path d="M12.5 6.5l5 5"/>'),
	arrow: ICON('<path d="M5 19L19 5"/><path d="M10 5h9v9"/>'),
	box: ICON('<rect x="5" y="5" width="14" height="14" rx="1.5"/>'),
	note: ICON('<path d="M5 6V4.5h14V6"/><path d="M12 4.5v15"/><path d="M9 19.5h6"/>'),
	list: ICON('<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>'),
	eraser: ICON('<path d="M8 20h12"/><path d="M5.6 14.4l7.8-7.8a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L11 19H8.2z"/><path d="M9.6 10.4l5 5"/>'),
	trash: ICON('<path d="M4 7h16"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7l1 12.5h9l1-12.5"/>'),
	help: ICON('<circle cx="12" cy="12" r="8.6"/><path d="M9.8 9.7a2.3 2.3 0 0 1 4.45.85c0 1.55-2.25 1.95-2.25 3.35"/><path d="M12 16.9h.01"/>'),
	send: ICON('<path d="M12 19V5.5"/><path d="M6.5 11L12 5.5l5.5 5.5"/>'),
	record: ICON('<circle cx="12" cy="12" r="7.6"/><circle class="rec-dot" cx="12" cy="12" r="3.4" fill="currentColor" stroke="none"/>'),
	/** Claude's mark in the kit: its pencil. */
	spark: `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M15.4 4.6l4 4L9.2 18.8l-5 1.2 1.2-5z" fill="#f52a65"/><path d="M13.8 6.2l4 4" stroke="#fff" stroke-width="1.3"/><path d="M5.4 15l3.6 3.6" stroke="#fff" stroke-width="1.1" opacity=".8"/></svg>`,
};

const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; }
.layer, .dock, .tray, .caption, .toast { font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; color: #1d1d1f; }
/* Laid out apart from the page, what the kit puts on it (numbers, notes, a shape's handles) is only painted over it:
   it never makes the page wider or longer, so a phone never zooms out to fit it and takes the dock off the screen. */
.layer { position: absolute; left: 0; top: 0; width: 0; height: 0; contain: layout; }
/* Over the capture, so a picked shape can be taken by its handles with a tool in hand. */
.layer.handles { z-index: 3; }
.badge { all: unset; position: absolute; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 50%; display: grid; place-items: center;
	font: 650 12px/1 -apple-system, system-ui, sans-serif; color: #fff; border: 2px solid #fff; box-shadow: 0 1px 4px rgba(0,0,0,.28); cursor: pointer;
	transition: transform .15s ease, opacity .2s ease; }
.badge.person { background: var(--person); }
.badge.claude { background: #c4234f; cursor: default; }
.badge.sent { opacity: .55; }
.badge.quiet { opacity: 0; pointer-events: none; }
.badge:hover, .badge.lit { transform: scale(1.18); }
.note { position: absolute; width: max-content; max-width: 280px; padding: 6px 10px; border-radius: 10px; font-size: 12.5px; line-height: 1.38;
	box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 6px 18px rgba(0,0,0,.09); pointer-events: none; display: flex; gap: 7px; align-items: flex-start; }
.note.person { background: #eef3ff; color: #1e3a8a; border: 1px solid #c9d8fd; }
.note.claude { background: #fff5f8; color: #29292b; border: 1px solid rgba(245,42,101,.5); }
.note .spark { flex: none; margin-top: 2px; }
.num { flex: none; width: 20px; height: 20px; border-radius: 50%; display: inline-grid; place-items: center; background: var(--person); color: #fff; font-weight: 650; font-size: 11px; }
.num.claude { background: #c4234f; }
.capture { position: fixed; inset: 0; pointer-events: none; touch-action: none; }
.capture.on { pointer-events: auto; cursor: crosshair; }
.capture.note { cursor: text; }
.hover { position: fixed; border: 1.5px dashed var(--person); border-radius: 6px; pointer-events: none; display: none; background: rgba(37,99,235,.04); }
/* Centred by its margins, as wide as what's in it up to the window (less its scrollbar) less a gutter: nothing in it
   is squeezed. */
.dock { position: fixed; left: 0; right: 0; bottom: 18px; margin-inline: auto; width: max-content; max-width: calc(100% - 16px);
	display: flex; align-items: center; gap: 3px; padding: 6px;
	background: #fff; border: 1px solid rgba(0,0,0,.07); border-radius: 16px; box-shadow: 0 10px 30px rgba(20,20,20,.13), 0 1px 2px rgba(20,20,20,.08);
	isolation: isolate; }
.dock > * { flex: none; }
.dock button { all: unset; position: relative; flex: none; width: 36px; height: 36px; display: grid; place-items: center; border-radius: 10px; color: #434348; cursor: pointer;
	transition: background-color .12s ease, color .12s ease; }
.dock button:hover { background: #f1f1f3; }
.dock button:focus-visible { box-shadow: 0 0 0 2px var(--person); }
.dock button[aria-pressed="true"] { background: #e8efff; color: var(--person); }
.dock button.locked::after { content: ""; position: absolute; right: 5px; top: 5px; width: 5px; height: 5px; border-radius: 50%; background: var(--person); }
.dock .sep { width: 1px; height: 22px; background: #e5e5e7; margin: 0 4px; }
.dock .count { position: absolute; top: 2px; right: 1px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; background: var(--person); color: #fff;
	font: 650 10px/15px -apple-system, system-ui, sans-serif; text-align: center; box-shadow: 0 0 0 2px #fff; }
.dock .claude { display: flex; align-items: center; gap: 6px; height: 24px; margin-left: 4px; padding: 0 10px 0 12px; border-left: 1px solid #e5e5e7;
	font: 500 12.5px/1 -apple-system, system-ui, sans-serif; color: #6d6d72; }
.dock .claude .dot { width: 7px; height: 7px; border-radius: 50%; background: #c5c5ca; }
.dock .claude.hub .dot { background: #e0a43a; }
.dock .claude.live .dot { background: #22a06b; }
/* Send hangs off the dock's right end, out of its flow, and is as wide whatever it says ("Send 1", "Send 12",
   "Sending…"): no tool moves as it comes, goes or counts. */
.dock .send { position: absolute; left: calc(100% + 9px); top: 0; bottom: 0; margin: auto 0; box-sizing: border-box; flex: none; width: auto; min-width: 106px; height: 40px; cursor: pointer;
	padding: 0 13px 0 10px; gap: 5px; display: flex; align-items: center; justify-content: center; border-radius: 12px;
	background: var(--person); color: #fff; font: 600 12.5px/1 -apple-system, system-ui, sans-serif; font-variant-numeric: tabular-nums;
	white-space: nowrap; box-shadow: 0 8px 22px rgba(37,99,235,.28), 0 1px 2px rgba(20,20,20,.12); }
.dock .send[hidden] { display: none; }
.dock .send:hover { background: #1d4fd7; }
.dock .send svg { flex: none; width: 16px; height: 16px; }
.dock .send.away { background: #fff; color: #4a5a7a; box-shadow: 0 0 0 1px rgba(0,0,0,.07), 0 10px 30px rgba(20,20,20,.13), 0 1px 2px rgba(20,20,20,.08); }
.dock .send.away:hover { background: #f1f3f8; }
/* A window too narrow for Send beside the dock centred: the two are centred together, and Send's room stays while
   it's away, so the tools stay put. A board with no Send of its own keeps the dock centred. */
@media (max-width: 859.98px) {
	.dock:not(.sendless) { left: 8px; right: calc(8px + 114px); }
}
/* A narrow window: the word Claude goes first (its dot and its mark stay), so the tools keep their size and Send
   its one line, beside them. */
@media (max-width: 719.98px) {
	.dock .claude { font-size: 0; gap: 4px; padding: 0 8px 0 10px; }
}
/* A phone, or a window as narrow: the dock fits the screen. The letters go (there's no keyboard), the keys card
   too, and Clear, which the Marks list has; if it's still too wide its tools scroll under Send, which is back at
   the dock's end and stays in sight at the right. Its room stays while it's away, so the tools stay put. */
@media (max-width: 639.98px) {
	.dock, .dock:not(.sendless) { left: 8px; right: 8px; bottom: 10px; gap: 0; padding: 4px; overflow-x: auto; scrollbar-width: none; }
	.dock:not(.sendless):not(.has-send) { right: calc(8px + 97px); }
	.dock::-webkit-scrollbar { display: none; }
	/* A tool reached with Tab scrolls clear of Send, not under it. */
	.dock.has-send { scroll-padding-inline-end: 100px; }
	.dock button { width: 32px; height: 32px; }
	.dock kbd, .dock [data-action="keys"], .dock [data-action="clear"] { display: none; }
	.dock .sep { margin: 0 1px; }
	.dock .claude { padding: 0 6px; margin-left: 2px; }
	.dock .send, .dock .send.away { position: sticky; left: auto; right: 0; top: auto; bottom: auto; margin: 0; z-index: 1; min-width: 97px; height: 32px;
		padding: 0 9px 0 7px; border-radius: 10px; font-size: 12px; box-shadow: -12px 0 8px -3px #fff; }
	.dock .send:not(.away) { box-shadow: -12px 0 8px -3px #fff, 0 1px 2px rgba(37,99,235,.35); }
	.dock .send.away { background: #eef1f7; }
	.dock .send.away:hover { background: #e3e8f2; }
}
.dock .send:disabled, .dock .send.busy { opacity: .7; cursor: default; }
/* Send on a page with scripts of its own: the hub's frame, see-through, over what the kit draws (see frameSend).
   The frame is light whatever the page's color-scheme, as its page is: a frame whose scheme differs from its
   element's is given an opaque backdrop, which would cover the button. It takes no click until it says it's ready. */
.send-frame { position: absolute; inset: 0; display: block; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; border-radius: inherit;
	background: transparent; color-scheme: light; pointer-events: none; }
.framed.ready:not(.busy) > .send-frame { pointer-events: auto; }
.dock .send.framed.focus, .tray .go.framed.focus, .reading-pill span.act.framed.focus { outline: 2px solid var(--person); outline-offset: 2px; }
.tray .go.framed, .reading-pill span.act.framed { position: relative; }
.dock .send.nudge { animation: nudge .45s ease 2; }
@keyframes nudge { 50% { transform: scale(1.08); } }
@media (prefers-reduced-motion: reduce) {
	.dock .send.nudge { animation: none; }
}
.dock .claude .cp-orbit { --cp-point: #3b3b40; }
@keyframes spin { to { transform: rotate(360deg); } }
.tray { position: fixed; right: 18px; bottom: calc(74px + var(--held-room, 0px)); width: 340px; max-height: min(62vh, 540px); overflow: auto; background: #fff; border: 1px solid rgba(0,0,0,.08);
	border-radius: 14px; box-shadow: 0 14px 40px rgba(0,0,0,.18); display: none; font: 13px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #1d1d1f; }
.tray.open { display: block; }
.tray header { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px 10px; border-bottom: 1px solid #ebebed; }
.tray header span { color: #87878c; font-size: 12px; }
.tray ul { list-style: none; margin: 0; padding: 4px 0; }
.tray li { display: grid; grid-template-columns: 22px 1fr auto; gap: 10px; padding: 9px 14px; align-items: start; }
.tray .earlier { border-top: 1px solid #ebebed; padding: 6px 0; }
.tray .earlier .toggle, .tray .earlier .wipe { all: unset; cursor: pointer; display: block; padding: 5px 14px; font-size: 12px; color: #6d6d72; }
.tray .earlier .wipe { color: #b42318; }
.tray li.past { opacity: .7; grid-template-columns: 22px 1fr; }
.tray li:hover { background: #f8f8fa; }
.tray p { margin: 0; }
.tray .said { color: #545459; font-style: italic; margin-top: 2px; }
.tray .state { color: #a0a0a5; font-size: 11.5px; margin-top: 2px; }
.tray .acts { display: flex; gap: 4px; align-items: flex-start; }
.tray .go { all: unset; cursor: pointer; font-size: 11.5px; font-weight: 600; color: var(--person); padding: 1px 7px; border-radius: 6px; border: 1px solid rgba(37,99,235,.35); }
.tray .go:hover { background: rgba(37,99,235,.08); }
.tray .x { all: unset; cursor: pointer; color: #a0a0a5; font-size: 16px; line-height: 20px; text-align: center; border-radius: 6px; width: 20px; }
.tray .x:hover { color: #b42318; background: #fdecea; }
/* Its buttons wrap as whole buttons onto a second row, never a word at a time. */
.tray footer { display: flex; flex-wrap: wrap; gap: 6px 8px; padding: 10px 14px 12px; border-top: 1px solid #ebebed; }
.tray footer button { all: unset; cursor: pointer; font-size: 12px; color: #545459; padding: 5px 9px; border-radius: 7px; border: 1px solid #e3e3e5; white-space: nowrap; }
.tray footer button:hover { background: #f8f8fa; }
.tray footer button:focus-visible { box-shadow: 0 0 0 2px var(--person); }
.caption { position: fixed; left: 18px; bottom: calc(74px + var(--held-room, 0px)); max-width: min(480px, 72vw); display: none; gap: 9px; align-items: flex-start; padding: 10px 14px;
	background: #fff5f8; border: 1px solid rgba(245,42,101,.5); border-radius: 14px; box-shadow: 0 10px 30px rgba(0,0,0,.14); font-size: 14px; line-height: 1.45; }
.caption.on { display: flex; }
.caption .spark { flex: none; margin-top: 3px; }
.toast { position: fixed; left: 50%; top: 16px; z-index: 4; transform: translate(-50%, -8px); opacity: 0; pointer-events: none; padding: 8px 14px; border-radius: 999px;
	background: #1d1d1f; color: #fff; font-size: 12.5px; transition: opacity .2s ease, transform .2s ease; }
:host(.has-versions) .toast { top: 54px; }
.toast.on { opacity: 1; transform: translate(-50%, 0); }
:host(.dark) .dock, :host(.dark) .tray { background: #252527; color: #eaeaec; border-color: rgba(255,255,255,.1); }
:host(.dark) .dock button { color: #d3d3d8; }
:host(.dark) .dock .claude .cp-orbit { --cp-point: #eaeaec; --cp-you: #86a8ff; }
:host(.dark) .dock .sep, :host(.dark) .dock .claude { border-color: rgba(255,255,255,.1); }
:host(.dark) .dock .sep { background: rgba(255,255,255,.1); }
:host(.dark) .dock .count { box-shadow: 0 0 0 2px #252527; }
:host(.dark) .dock kbd { color: #7a7a7f; }
:host(.dark) .dock button:hover, :host(.dark) .tray li:hover { background: rgba(255,255,255,.06); }
:host(.dark) .dock button[aria-pressed="true"] { background: rgba(37,99,235,.22); color: #9db8ff; }
:host(.dark) .dock .send { color: #fff; }
:host(.dark) .dock .send:hover { background: #1d4fd7; }
:host(.dark) .dock .send.away { background: #252527; color: #c8cfdc; box-shadow: 0 0 0 1px rgba(255,255,255,.1), 0 10px 30px rgba(0,0,0,.4); }
:host(.dark) .dock .send.away:hover { background: #2e2e31; }
@media (max-width: 639.98px) {
	:host(.dark) .dock .send, :host(.dark) .dock .send.away { box-shadow: -12px 0 8px -3px #252527; }
	/* Opaque, so the tools scrolled under it don't show through. */
	:host(.dark) .dock .send.away { background: #363638; }
	:host(.dark) .dock .send.away:hover { background: #3d3d40; }
}
:host(.dark) .tray header, :host(.dark) .tray footer { border-color: rgba(255,255,255,.08); }
:host(.dark) .tray .said { color: #c1c1c6; }
:host(.dark) .tray footer button { color: #d3d3d8; border-color: #444449; }
:host(.dark) .caption, :host(.dark) .note.claude { background: #262628; color: #ededef; }
`;

const ERASER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26"><circle cx="13" cy="13" r="10" fill="rgba(255,255,255,0.55)" stroke="#555" stroke-width="1.5"/></svg>')}") 13 13, cell`;

const MORE_STYLE = `
.drop { position: fixed; inset: 0; display: none; place-items: center; background: rgba(37,99,235,.08); border: 3px dashed rgba(37,99,235,.55);
	border-radius: 18px; margin: 10px; pointer-events: none; font: 14px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #1e3a8a; }
.drop.on { display: grid; }
.drop div { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 18px 24px; border-radius: 14px; background: #fff;
	box-shadow: 0 12px 34px rgba(0,0,0,.16); }
.drop b { font-size: 16px; }
.drop span { color: #545459; font-size: 13px; }
.handle { position: absolute; width: 10px; height: 10px; margin: -5px 0 0 -5px; box-sizing: border-box; background: #fff;
	border: 1.5px solid var(--person); border-radius: 2px; pointer-events: auto; touch-action: none; z-index: 3; }
.handle.end { width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%; }
.tray li { cursor: pointer; }
.dock kbd { position: absolute; right: 4px; bottom: 3px; font: 600 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #b0b0b5;
	letter-spacing: 0; pointer-events: none; }
.dock button:hover kbd { color: #87878c; }
.dock button[aria-pressed="true"] kbd { color: var(--person); opacity: .75; }
.keys { position: fixed; left: 50%; bottom: calc(72px + var(--held-room, 0px)); transform: translateX(-50%); width: min(400px, 92vw); padding: 12px 16px 14px;
	max-height: calc(100vh - 88px - var(--held-room, 0px)); overflow-y: auto; overscroll-behavior: contain;
	background: #fff; border: 1px solid rgba(0,0,0,.08); border-radius: 14px; box-shadow: 0 14px 40px rgba(0,0,0,.18);
	font: 13px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #1d1d1f; }
.keys[hidden] { display: none; }
.keys header { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
.keys header span { color: #87878c; font-size: 12px; }
.keys dl { display: grid; grid-template-columns: 92px 1fr; gap: 7px 12px; margin: 0; align-items: center; }
.keys dt { color: #545459; font-size: 12px; white-space: nowrap; }
.keys dd { margin: 0; }
/* A page's own keys, and a recording's while it's reviewed, each under its name above the kit's. */
.keys h3 { margin: 0 0 8px; font: 600 11.5px/1.3 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #87878c; }
.keys .group { margin-bottom: 14px; }
.keys .group[hidden], .keys:not(.grouped) h3.marking, .keys kbd[hidden] { display: none; }
:host(.dark) .keys h3 { color: #99999e; }
.keys kbd { display: inline-block; min-width: 20px; padding: 2px 5px; border-radius: 5px; border: 1px solid #d8d8dd; border-bottom-width: 2px;
	background: #f8f8fa; font: 600 11.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: center; color: #3c3c41; }
:host(.dark) .keys { background: #252527; color: #eaeaec; border-color: rgba(255,255,255,.1); }
:host(.dark) .keys kbd { background: #1d1d1f; border-color: #444449; color: #d3d3d8; }
:host(.dark) .keys dt, :host(.dark) .dock kbd { color: #a0a0a5; }
.ink-text { position: absolute; width: max-content; max-width: 220px; min-width: 4px; padding: 1px 4px; border-radius: 6px;
	font: 600 18px/1.28 "Noteworthy", "Chalkboard SE", "Segoe Print", "Comic Sans MS", cursive; color: var(--person);
	white-space: pre-wrap; overflow-wrap: anywhere; cursor: text; outline: none;
	text-shadow: 0 0 2px #fff, 0 0 3px #fff, 0 0 5px #fff; }
/* Opaque, so the placeholder and the words typed never mix with the page's under them. */
.ink-text.editing { min-width: 170px; background: #fff; box-shadow: 0 0 0 1.5px rgba(37,99,235,.35), 0 4px 14px rgba(0,0,0,.08); caret-color: var(--person); }
:host(.dark) .ink-text.editing { background: #1d1d1f; box-shadow: 0 0 0 1.5px rgba(157,184,255,.45), 0 4px 14px rgba(0,0,0,.4); }
.ink-text.editing:empty::before { content: attr(data-placeholder); opacity: .42; pointer-events: none; }
.ink-text.away { visibility: hidden; }
:host(.dark) .ink-text { color: #9db8ff; text-shadow: 0 0 2px #000, 0 0 4px #000, 0 0 6px #000; }
.reading-pill { position: absolute; display: flex; align-items: center; gap: 7px; width: max-content; max-width: min(460px, calc(100vw - 24px));
	padding: 4px 6px 4px 4px; border-radius: 999px; background: #1d1d1f; color: #fff; font: 500 12.5px/1.3 -apple-system, system-ui, sans-serif;
	box-shadow: 0 6px 18px rgba(0,0,0,.22); }
.reading-pill .words { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 380px; padding-right: 4px; }
.reading-pill button, .reading-pill span.act { all: unset; flex: none; cursor: pointer; padding: 3px 9px; border-radius: 999px; background: rgba(255,255,255,.14); font-size: 12px; }
.reading-pill button:hover, .reading-pill span.act:hover { background: rgba(255,255,255,.28); }
.capture.text { cursor: text; }
.capture.eraser { cursor: ${ERASER_CURSOR}; }
.toast.on { pointer-events: auto; }
.toast button { all: unset; margin-left: 12px; font-weight: 650; color: #9db8ff; cursor: pointer; }

.badge.resolved { background: #1f9d63; opacity: 1; }
.badge.quiet, .badge.quiet.resolved { opacity: 0; pointer-events: none; }
.badge .answer { position: absolute; left: 26px; top: 50%; transform: translateY(-50%); max-width: 280px; padding: 3px 9px; border-radius: 999px;
	background: #fff; color: #17663f; box-shadow: 0 0 0 1px rgba(31,157,99,.35), 0 4px 14px rgba(0,0,0,.08);
	font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
/* Left of its number, where the number is too near its room's right edge for it (see fitAnswer). */
.badge .answer.before { left: auto; right: 26px; }
:host(.dark) .badge .answer { background: #1f2a24; color: #7fe0ae; }
.tray li.resolved .what { opacity: .6; }
.tray li.resolved .state { color: #17663f; }
:host(.dark) .tray li.resolved .state { color: #7fe0ae; }
.offline { position: fixed; left: 50%; bottom: calc(76px + var(--held-room, 0px)); transform: translateX(-50%); z-index: 3; max-width: min(560px, 88vw); padding: 9px 14px; border-radius: 12px;
	background: #fff7e6; color: #6b4a00; box-shadow: 0 0 0 1px rgba(224,164,58,.45), 0 8px 24px rgba(0,0,0,.1); font: 13px/1.45 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
.offline code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: rgba(224,164,58,.18); padding: 1px 5px; border-radius: 5px; }
.offline[hidden], .versions[hidden] { display: none; }
.versions { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 3; display: flex; align-items: center; gap: 4px; padding: 4px; border-radius: 12px;
	background: #fff; color: #3b3b40; box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 8px 22px rgba(0,0,0,.1); font: 500 12.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
.versions span { padding: 0 8px; white-space: nowrap; }
.versions button { all: unset; cursor: pointer; padding: 6px 10px; border-radius: 8px; white-space: nowrap; }
.versions button:hover:not(:disabled) { background: #eeeef0; }
.versions button:disabled { opacity: .35; cursor: default; }
.versions.older { box-shadow: 0 0 0 1.5px var(--person), 0 8px 22px rgba(0,0,0,.1); }
.versions.older button:last-child { background: var(--person); color: #fff; }
:host(.dark) .versions { background: #252527; color: #eaeaec; }
.ink-text.listening { box-shadow: 0 0 0 2px #e5484d; }
.ink-text.listening::after { content: "● Listening"; margin-left: 8px; color: #e5484d; font-size: 11px; }
/* Above the dock, where the kit's script places it (see placeHeld); one line, cut short with an ellipsis. */
.held-pill { position: fixed; left: 14px; bottom: 76px; z-index: 2; display: flex; align-items: center; gap: 10px;
	max-width: min(460px, calc(100% - 28px)); padding: 6px 6px 6px 14px; white-space: nowrap;
	border-radius: 999px; background: #1d1d1f; color: #fff; font: 500 13px/1.3 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.2); pointer-events: auto; }
.held-pill[hidden] { display: none; }
.held-pill::before { content: ""; flex: none; width: 8px; height: 8px; border-radius: 50%; background: #e0a43a; }
.held-pill .words { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.held-pill button { all: unset; flex: none; cursor: pointer; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,.14); font-size: 12px; }
.held-pill button:hover { background: rgba(255,255,255,.24); }
.dock [data-action="record"][hidden] { display: none; }
.dock [data-action="record"].recording { width: auto; min-width: 36px; padding: 0 9px; display: flex; gap: 5px; color: #e5484d; background: rgba(229,72,77,.1); }
.dock [data-action="record"].recording .rec-dot { animation: cp-recording 1s ease-in-out infinite; }
/* As wide at 20 s as at 0 s: the dock doesn't move as the seconds go by. */
.dock .rec-time { min-width: 2.2em; font: 600 12px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; font-variant-numeric: tabular-nums; }
.dock .rec-time[hidden] { display: none; }
@keyframes cp-recording { 50% { opacity: .3; } }
.rec-menu { position: fixed; z-index: 2147483002; width: 260px; box-sizing: border-box; padding: 5px; background: #fff; color: #1d1d1f; border-radius: 12px;
	box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 12px 32px rgba(20,20,20,.18); font: 13px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
.rec-menu[hidden] { display: none; }
.rec-menu button { all: unset; box-sizing: border-box; display: block; width: 100%; padding: 8px 10px; border-radius: 8px; cursor: pointer; }
.rec-menu button:hover, .rec-menu button:focus-visible { background: #f0f0f2; }
.rec-menu b { display: block; font-weight: 600; }
.rec-menu span { color: #6d6d72; font-size: 12px; }
:host(.dark) .rec-menu { background: #252527; color: #eaeaec; }
:host(.dark) .rec-menu button:hover, :host(.dark) .rec-menu button:focus-visible { background: rgba(255,255,255,.07); }
:host(.dark) .rec-menu span { color: #99999e; }
.badge.offstage:not(.quiet), .ink-text.offstage, .note.offstage { opacity: .4; }
.badge.refused { background: #fff; color: var(--person); border: 2px dashed var(--person); }
.tray li.refused .state { color: #b42318; }
:host(.dark) .tray li.refused .state { color: #ff8a80; }
.tray .said { white-space: pre-line; }
.ink-text.editing[data-hint]::after { content: attr(data-hint); position: absolute; left: -1px; top: calc(100% + 6px); width: max-content; max-width: 300px;
	padding: 4px 10px; border-radius: 10px; background: #1d1d1f; color: #fff; text-shadow: none; white-space: normal; pointer-events: none;
	font: 500 12px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; box-shadow: 0 6px 18px rgba(0,0,0,.22); }
:host(.dark) .ink-text.editing[data-hint]::after { box-shadow: 0 0 0 1px rgba(255,255,255,.16), 0 6px 18px rgba(0,0,0,.4); }
/* What the mark just made reads as, and the keys where there's a keyboard, beside the note being written: under it,
   or over it when the mark is below. A tool's hint, or listening, takes its place meanwhile. */
.ink-text.editing[data-caption]:not([data-hint]):not(.listening)::after { content: attr(data-caption); position: absolute; left: -1px; top: calc(100% + 6px);
	width: max-content; max-width: min(340px, var(--caption-room, 340px)); padding: 4px 9px; border-radius: 9px; background: #fff; color: #545459; text-shadow: none;
	white-space: pre-line; overflow-wrap: anywhere; pointer-events: none; font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
	box-shadow: 0 0 0 1px rgba(0,0,0,.07), 0 6px 18px rgba(0,0,0,.1); }
.ink-text.editing[data-caption-at="above"][data-caption]:not([data-hint]):not(.listening)::after,
.ink-text.editing[data-caption-at="above"][data-hint]::after { top: auto; bottom: calc(100% + 6px); }
:host(.dark) .ink-text.editing[data-caption]:not([data-hint]):not(.listening)::after { background: #252527; color: #c1c1c6;
	box-shadow: 0 0 0 1px rgba(255,255,255,.12), 0 6px 18px rgba(0,0,0,.4); }
.dock .gone { display: flex; align-items: center; gap: 12px; max-width: min(520px, calc(100vw - 40px)); padding: 0 2px 0 10px;
	font: 500 13px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: #3c3c41; }
.dock .gone[hidden], .dock .gone button[hidden] { display: none; }
.dock.forgotten > :not(.gone) { display: none !important; }
.dock .gone button { flex: none; width: auto; height: 32px; padding: 0 13px; background: var(--person); color: #fff; font: 600 12.5px/1 -apple-system, system-ui, sans-serif; }
.dock .gone button:hover, :host(.dark) .dock .gone button:hover { background: #1d4fd7; }
:host(.dark) .dock .gone { color: #d3d3d8; }
:host(.dark) .dock .gone button { color: #fff; }
.tray .wipe-ask { display: flex; align-items: center; gap: 4px; padding: 3px 14px 5px; font-size: 12px; color: #545459; }
.tray .wipe-ask span { margin-right: 4px; }
.tray .earlier .wipe-ask .wipe, .tray .wipe-ask .no { all: unset; cursor: pointer; display: inline-block; padding: 2px 9px; border-radius: 6px; font-size: 12px; }
.tray .earlier .wipe-ask .wipe { background: #fdecea; color: #b42318; font-weight: 600; }
.tray .wipe-ask .no { color: #545459; }
.tray .wipe-ask .no:hover { background: #f1f1f3; }
.tray .wipe-ask button:focus-visible { box-shadow: 0 0 0 2px var(--person); }
:host(.dark) .tray .earlier { border-color: rgba(255,255,255,.08); }
:host(.dark) .tray .earlier .wipe { color: #ff8a80; }
:host(.dark) .tray .wipe-ask, :host(.dark) .tray .wipe-ask .no { color: #c1c1c6; }
:host(.dark) .tray .earlier .wipe-ask .wipe { background: rgba(255,138,128,.16); color: #ff8a80; }
:host(.dark) .tray .wipe-ask .no:hover { background: rgba(255,255,255,.06); }
`;

/** One kit per page, however many times it's loaded (the viewer imports it; a page may carry a tag too). */
export const kit = window.__contextpen ?? createKit();
