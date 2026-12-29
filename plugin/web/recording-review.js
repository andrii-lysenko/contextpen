/**
 * Reviewing a recording in the page itself. The recorded animations play again on their own elements (scrubbed,
 * or at full, half or quarter speed); a timeline below has a lane for each element that moved, the slow frames and
 * the layout shifts; and a comment box: a comment on a stretch or on one animation becomes a mark carrying what moved
 * then, how, and where in the code. Strokes drawn on the page meanwhile are marks at that moment of the recording.
 *
 * A canvas filmed while recording shows its recorded frames in its place, in step with the timeline; a mark on it, or a
 * comment on its stretch, carries a strip of those frames (cut to what the mark covers) for Claude to look at.
 */
import { cutOf, filmPicture, stripTimes } from "./canvas-film.js";
import { painterFor } from "./canvas-paint.js";
import { createEasingEditor, EASING_STYLE } from "./easing-editor.js";
import { cancelOwnFrame, contextOf, holdPage, ownFrame, REPLAY } from "./recorder.js";
import { animationLabel, beginsAt, bezierOf, bezierText, diffTraces, easingOf, isBackgroundLoop, motionOf, runsOf, sameAnimationIn, settledAt, soundTrace, timingWords } from "./recording-words.js";

const SPEEDS = [1, 0.5, 0.25];
const seconds = (ms) => (Math.max(0, ms) / 1000).toFixed(2);
const sec = (ms) => `${seconds(ms)} s`;
const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const REVIEW_STYLE = `
.rec { --rec-bg: #fff; --rec-text: #1d1d1f; --rec-muted: #6d6d72; --rec-line: #e3e3e5; --rec-lane: #f2f2f4; --rec-chosen: rgba(37,99,235,.14);
	position: fixed; left: 12px; right: 12px; bottom: calc(76px + var(--held-room, 0px)); z-index: 2147483000; display: grid;
	grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr) auto; grid-template-areas: "head" "diff" "body" "form";
	max-height: min(300px, 46vh); background: var(--rec-bg); color: var(--rec-text); border-radius: 14px; transition: right .18s ease;
	box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 18px 48px rgba(20,20,20,.22); font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
:host(.dark) .rec { --rec-bg: #1c1c1e; --rec-text: #eaeaec; --rec-muted: #99999e; --rec-line: #323237; --rec-lane: #242426; --rec-chosen: rgba(125,156,255,.18); }
.rec > * { min-width: 0; }
.rec header { grid-area: head; display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--rec-line); }
.rec header b { font-weight: 650; flex: none; }
.rec .meta, .rec .time { color: var(--rec-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.rec .meta { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.rec .time { flex: none; margin-right: auto; }
.rec .time .now { display: inline-block; text-align: right; }
.rec button { all: unset; box-sizing: border-box; cursor: pointer; padding: 4px 9px; border-radius: 8px; color: var(--rec-text); font: inherit; white-space: nowrap; }
.rec button:hover { background: var(--rec-lane); }
.rec button:focus-visible { outline: 2px solid #7d9cff; }
.rec .play, .rec .close { min-width: 30px; text-align: center; }
.rec .speed { min-width: 37px; text-align: center; }
.rec .play, .rec .speed, .rec .follow, .rec .again, .rec .close, .rec .add { flex: none; }
.rec .again .short, .rec .again .icon { display: none; }
.rec .body { grid-area: body; display: grid; grid-template-columns: 150px minmax(0,1fr); overflow-y: auto; overscroll-behavior: contain; min-height: 0; }
.rec .names div { height: 24px; margin-bottom: 4px; padding: 0 8px 0 10px; line-height: 24px; font-size: 12px; color: var(--rec-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rec .names .rule { height: 34px; }
.rec .lanes { position: relative; margin-right: 12px; cursor: crosshair; user-select: none; -webkit-user-select: none; touch-action: none; }
.rec header, .rec .names { user-select: none; -webkit-user-select: none; }
.rec .ruler { position: relative; height: 34px; font-size: 11px; color: var(--rec-muted); cursor: ew-resize; font-variant-numeric: tabular-nums; }
.rec .ruler span { position: absolute; top: 2px; transform: translateX(-50%); white-space: nowrap; }
.rec .ruler span:first-child { transform: none; }
.rec .ruler span.last { transform: translateX(-100%); }
.rec .lane { position: relative; height: 24px; margin-bottom: 4px; border-radius: 6px; background: var(--rec-lane); }
.rec .clip { position: absolute; top: 2px; bottom: 2px; min-width: 4px; padding: 0 6px; border-radius: 4px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
	font: 500 11px/20px -apple-system, system-ui, sans-serif; color: #fff; cursor: pointer; box-sizing: border-box; }
.rec .clip.css-animation { background: #3e63dd; }
.rec .clip.css-transition { background: #2f9e6a; }
.rec .clip.web-animation { background: #7c4dbd; }
.rec .clip.script { background: repeating-linear-gradient(135deg, #c2722c 0 6px, #ad6426 6px 12px); }
.rec .clip.scroll { background: repeating-linear-gradient(90deg, #7a7a83 0 10px, #8d8d96 10px 12px); }
.rec .clip.film { background: repeating-linear-gradient(90deg, #3f3f46 0 12px, #5b5b63 12px 14px); }
.rec .clip.three-clip { background: #0e7490; }
.rec .clip.three-moved { background: repeating-linear-gradient(135deg, #0e7490 0 6px, #0b5f75 6px 12px); }
.rec .clip.chosen { box-shadow: 0 0 0 2px #7d9cff, 0 0 0 4px rgba(125,156,255,.35); }
.rec .clip.running::after { content: "→"; position: absolute; right: 4px; }
.rec .tick { position: absolute; top: 3px; bottom: 3px; width: 3px; margin-left: -1px; border-radius: 2px; }
.rec .tick.slow { background: #e5484d; }
.rec .tick.shift { background: #e0a43a; }
.rec .selection { position: absolute; top: 34px; bottom: 0; background: var(--rec-chosen); border-left: 2px solid #7d9cff; border-right: 2px solid #7d9cff; pointer-events: none; }
.rec .playhead { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: #e5484d; pointer-events: none; }
.rec .pin { --pin: #2563eb; position: absolute; top: 16px; width: 16px; height: 16px; margin-left: -8px; padding: 0; border-radius: 50%; background: var(--pin); color: #fff; font: 600 10px/16px -apple-system, system-ui, sans-serif; text-align: center; cursor: pointer; z-index: 2; }
.rec .pin:hover { background: var(--pin); box-shadow: 0 0 0 2px var(--rec-bg), 0 0 0 3.5px var(--pin); }
.rec .pin:focus-visible { outline-offset: 1px; }
.rec .pin.claude { --pin: #c4234f; }
.rec .pin.resolved { --pin: #1f9d63; }
.rec form { grid-area: form; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-top: 1px solid var(--rec-line); }
.rec .what { color: var(--rec-muted); max-width: 45%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rec .what b { color: var(--rec-text); font-weight: 600; }
.rec input { all: unset; box-sizing: border-box; flex: 1; min-width: 0; height: 32px; padding: 0 10px; border-radius: 8px; background: var(--rec-lane); color: var(--rec-text); font: 13.5px -apple-system, system-ui, sans-serif; }
.rec input:focus { box-shadow: inset 0 0 0 1.5px #7d9cff; }
.rec .add { background: #2563eb; color: #fff; font-weight: 600; padding: 6px 12px; }
.rec .add:hover { background: #1d4fd7; }
.rec .empty { padding: 14px; color: var(--rec-muted); }
.rec .versus { position: relative; display: flex; flex: none; max-width: 190px; }
.rec .versus select, .rec .versus .face { all: unset; box-sizing: border-box; height: 26px; padding: 0 8px; border-radius: 8px; background: var(--rec-lane); color: var(--rec-text); font: 12px/26px -apple-system, system-ui, sans-serif; white-space: nowrap; }
.rec .versus select { min-width: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; }
.rec .versus select:focus-visible, .rec .versus select:focus-visible + .face { outline: 2px solid #7d9cff; }
.rec .versus .face { display: none; padding: 0 9px; }
.rec .versus.on .face { background: var(--rec-chosen); color: #2563eb; }
:host(.dark) .rec .versus.on .face { color: #9db4ff; }
.rec .versus[hidden], .rec .follow[hidden] { display: none; }
.rec .follow { background: var(--rec-lane); font-size: 12px; }
/* The header's words, shorter a step at a time where its controls don't all fit on its line (see fitHeader). */
.rec > header.no-meta .meta, .rec > header.no-title > b { display: none; }
.rec > header.short-follow .follow .recordings, .rec > header.shorter-follow .follow .scrolling { display: none; }
.rec > header.short-again .again .long, .rec > header.short-time .time .unit { display: none; }
.rec > header.short-again .again .short { display: inline; }
.rec > header.short-versus .versus select { position: absolute; inset: 0; opacity: 0; }
.rec > header.short-versus .versus .face { display: block; }
.rec > header.tight { gap: 4px; }
.rec > header.tight > button, .rec > header.tight .versus .face { padding-left: 7px; padding-right: 7px; }
.rec > header.tight .speed { min-width: 33px; }
.rec > header.icon-again .again .short { display: none; }
.rec > header.icon-again .again .icon { display: inline; }
.rec > header.no-total .time .unit { display: inline; }
.rec > header.no-total .time .total { display: none; }
.rec > header.squeeze .time { flex: 0 1 auto; min-width: 0; overflow: hidden; }
.rec .diff { grid-area: diff; padding: 6px 10px; border-bottom: 1px solid var(--rec-line); color: var(--rec-muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rec .diff b { color: var(--rec-text); font-weight: 600; }
.rec .diff[hidden] { display: none; }
.rec .clip.ghost { background: none; color: var(--rec-muted); border: 1.5px dashed #adadb2; pointer-events: none; z-index: 0; line-height: 17px; }
.rec .names .ghost-name { font-style: italic; opacity: .7; }
${EASING_STYLE}
@media (max-width: 640px) { .rec { left: 6px; right: 6px; bottom: calc(64px + var(--held-room, 0px)); } .rec .body { grid-template-columns: 96px minmax(0,1fr); } .rec .what { display: none; } }
@media (prefers-reduced-motion: reduce) { .rec { transition: none; } }
`;

/**
 * Opens the review of a recording over the page. `kit` gives what it needs of the kit: its shadow root, adding a
 * mark, sending, its marks, a toast, and where to say the moment strokes are made at; `canvasHook`, where it gives
 * it, is what the page says of its canvases (`keys: false` keeps the review's keys from it too). Gives `close`,
 * `seek`, and `dismiss` for the kit's Esc: it lets go of what's chosen first, and says whether there was any.
 */
export const openReview = (given) => {
	// What opening takes of the page (its motion held, its scroll, its keys), each with how it's given back: a review
	// that fails part-way gives all of it back, last taken first, so the page is never left held behind no panel. Then
	// it throws on, for whoever opened it to say so.
	const taken = [];
	try {
		return openHeld(given, taken);
	} catch (error) {
		for (const giveBack of taken.reverse()) {
			try {
				giveBack();
			} catch {
				// The rest is still given back.
			}
		}
		throw error;
	}
};

const openHeld = ({ root, id, trace: given, live: givenLive, kit, films = null, versus = null, onRecordAgain, onClose }, taken) => {
	// Read as what's sound of it: a recording kept with gaps in it shows what's left, and its header says some is missing.
	const trace = soundTrace(given);
	if (!trace) throw new Error("That isn't a recording.");
	// The elements to replay on: the recording's own, or (given a way to find them) found for the trace as it's read.
	const live = typeof givenLive === "function" ? givenLive(trace) : givenLive;
	const duration = Math.max(trace.duration, 1);
	const elements = new Map(trace.elements.map((element) => [element.id, element]));
	// The page holds still while it's reviewed: what moves is the recording, not the page running on underneath.
	const release = holdPage({ isOurs: kit.isOurs ?? (() => false) });
	let holding = true;
	const letGo = () => {
		if (!holding) return;
		holding = false;
		release();
	};
	taken.push(letGo);
	// The page scrolls as it did while recording, so what shows lines up with the films and the replay. Moved by the
	// person (to see what moved out of sight), it stays where they put it until they ask it to follow again; it goes
	// back where it was when the review closes.
	const scrolls = trace.scroll ?? [];
	const scrolledFrom = { x: scrollX, y: scrollY };
	taken.push(() => scrolls.length && window.scrollTo({ left: scrolledFrom.x, top: scrolledFrom.y, behavior: "instant" }));
	let followScroll = true;
	/** Where the page is scrolled to, within how far it scrolls: a bounce past its end (as iOS gives) isn't a move. */
	const pageAt = () => {
		const page = document.scrollingElement ?? document.documentElement;
		return { x: clamp(scrollX, 0, Math.max(0, page.scrollWidth - page.clientWidth)), y: clamp(scrollY, 0, Math.max(0, page.scrollHeight - page.clientHeight)) };
	};
	/** Where the page was last seen, put there by the recording's scroll or moved by anything but the person. */
	let placed = pageAt();
	const scrollAsRecorded = (at) => {
		if (!scrolls.length || !followScroll) return;
		let sample = scrolls[0];
		for (const one of scrolls) if (one[0] <= at) sample = one;
		if (Math.abs(scrollX - sample[1]) < 1 && Math.abs(scrollY - sample[2]) < 1) return;
		window.scrollTo({ left: sample[1], top: sample[2], behavior: "instant" });
		placed = pageAt();
	};
	/** A scrollable box the event is in (a list, a panel): it scrolls itself, as it would. */
	const innerScroller = (event) =>
		event.composedPath?.().some((node) => {
			if (!(node instanceof Element) || node === document.documentElement || node === document.body) return false;
			const style = getComputedStyle(node);
			return /(auto|scroll)/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1);
		});
	const letScrollGo = () => {
		if (!followScroll || !scrolls.length) return;
		followScroll = false;
		$(".follow").hidden = false;
		fitHeader();
	};
	/**
	 * When the person last did what scrolls a page (a wheel, a key), and whether a finger is on the screen: the page
	 * moving then, or just after (a smooth scroll setting off, a flick's glide), is the person's doing.
	 */
	let handAt = -Infinity;
	let touching = false;
	const HAND_MS = 500;
	/** The keys that scroll a page, or move the focus to what it then scrolls to. */
	const SCROLL_KEYS = [" ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Tab"];
	/**
	 * The page scrolled. Moved by the person, it stays where they put it: Follow offers the recording's scroll back.
	 * A wheel or a swipe that moved nothing (a short page, one already at its end) leaves it following.
	 */
	const onScroll = () => {
		const now = pageAt();
		const moved = Math.abs(now.x - placed.x) >= 1 || Math.abs(now.y - placed.y) >= 1;
		placed = now;
		if (moved && (touching || performance.now() - handAt < HAND_MS)) letScrollGo();
	};
	const onWheel = (event) => {
		handAt = performance.now();
		if (event.composedPath?.().some((node) => node instanceof Element && kit.isOurs?.(node)) || innerScroller(event)) return;
		// The page's own smooth scrolling (Lenis) waits with the rest of it: the review scrolls it instead, and sees at
		// once whether that moved it.
		event.preventDefault();
		const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
		window.scrollBy({ left: event.deltaX * unit, top: event.deltaY * unit, behavior: "instant" });
		onScroll();
	};
	const onTouch = (event) => {
		touching = event.touches.length > 0;
		handAt = performance.now();
	};
	const onKeyHand = (event) => {
		if (SCROLL_KEYS.includes(event.key)) handAt = performance.now();
	};
	// A touch scrolls the page as it would (passive, so the browser needn't wait to scroll), and a key too, where the
	// review doesn't take it.
	const handInputs = [
		["wheel", onWheel, { capture: true, passive: false }],
		["touchstart", onTouch, { capture: true, passive: true }],
		["touchend", onTouch, { capture: true, passive: true }],
		["touchcancel", onTouch, { capture: true, passive: true }],
		["keydown", onKeyHand, { capture: true }],
	];
	for (const [name, handler, options] of handInputs) addEventListener(name, handler, options);
	addEventListener("scroll", onScroll, { passive: true });
	taken.push(() => {
		for (const [name, handler] of handInputs) removeEventListener(name, handler, { capture: true });
		removeEventListener("scroll", onScroll);
	});
	const safeQuery = (selector) => {
		try {
			return selector ? document.querySelector(selector) : null;
		} catch {
			return null;
		}
	};
	// The canvases filmed: each film's file (made here, or fetched from the hub), and the canvas it shows in.
	const filmed = (trace.films ?? []).map((film) => {
		const here = films?.find((one) => one.id === film.id);
		const element = here?.canvas?.isConnected ? here.canvas : safeQuery(film.selector);
		return { ...film, url: here?.url ?? null, own: false, element, video: null, overlay: null, length: 0 };
	});
	/** A filmed canvas, by a selector of it (a three.js scene's names its canvas by the kit's): by its element. */
	const filmOfCanvas = (selector) => {
		const canvas = safeQuery(selector);
		return filmed.find((one) => (canvas && one.element === canvas) || one.selector === selector || one.path === selector) ?? null;
	};
	/** An element as the recording names it, found on the page: by its own selector, or the kit's. */
	const findNamed = (named) => safeQuery(named?.selector) ?? safeQuery(named?.path);
	/**
	 * The element an animation played on: the one kept with the recording, or, where that's gone or wasn't kept (a
	 * recording opened again, one whose element had no slot for its frames), the one the recording names.
	 */
	const playedOn = (index) => {
		const kept = live?.animations[index]?.element;
		if (kept?.isConnected) return kept;
		const animation = trace.animations[index];
		return findNamed(elements.get(animation?.element) ?? animation?.target) ?? kept ?? null;
	};
	/** A recorded element, on the page: the one kept with the recording, else the one its selectors find. */
	const elementOn = (elementId) => {
		const kept = live?.elements.get(elementId);
		if (kept?.isConnected) return kept;
		return findNamed(elements.get(elementId)) ?? kept ?? null;
	};
	const panel = document.createElement("section");
	panel.className = "rec";
	panel.setAttribute("role", "region");
	panel.setAttribute("aria-label", "Recording");
	const slow = trace.longFrames.length;
	panel.innerHTML = `
		<header>
			<b>Recording</b>
			<span class="meta"></span>
			<button class="play" type="button" aria-label="Play" aria-keyshortcuts="Space K" title="Play or pause (Space) · ← → a frame (⇧ 100 ms) · Home, End: the start, the end">▶</button>
			<button class="speed" type="button" title="Speed: play it slower to see it">1×</button>
			<span class="time"><span class="now"></span><span class="unit"> s</span><span class="total"></span></span>
			<button class="follow" type="button" hidden aria-label="Follow the recording's scroll" title="Scroll the page as it was when it was recorded">Follow<span class="recordings"> the recording's</span><span class="scrolling"> scroll</span></button>
			<label class="versus" hidden title="Compare with another recording of this page"><select aria-label="Compare with another recording"></select><span class="face" aria-hidden="true">vs</span></label>
			<button class="again" type="button" aria-label="Record again" title="Record again"><span class="long">Record again</span><span class="short">Again</span><span class="icon">↻</span></button>
			<button class="close" type="button" aria-label="Close the recording" aria-keyshortcuts="Escape" title="Close (Esc): the page shows as it is">✕</button>
		</header>
		<div class="diff" hidden></div>
		<div class="body"><div class="names"><div class="rule"></div></div><div class="lanes"><div class="ruler"></div></div></div>
		<form><span class="what"></span><input type="text" autocomplete="off" placeholder="What should change?" aria-label="Comment on the recording" /><button class="add" type="submit">Add</button></form>`;
	root.append(panel);
	taken.push(() => panel.remove());
	const $ = (selector) => panel.querySelector(selector);
	const counted = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
	const threeClips = trace.three?.clips ?? [];
	const threeObjects = trace.three?.objects ?? [];
	// What the recorder's limits left out, and what wasn't kept whole (see soundTrace): each said in the header.
	const limited = Boolean(trace.dropped && (trace.dropped.animations || trace.dropped.elements || trace.dropped.samples));
	const damaged = Number(trace.dropped?.damaged) || 0;
	const parts = [
		trace.animations.length || !(trace.films?.length || threeObjects.length) ? counted(trace.animations.length, "animation") : "",
		trace.films?.length ? `${counted(trace.films.length, "film")}` : "",
		threeClips.length ? counted(threeClips.length, "3D clip") : "",
		threeObjects.length ? `${counted(threeObjects.length, "3D object")} moved` : "",
		slow ? counted(slow, "slow frame") : "",
		limited ? "hit its limits" : "",
		damaged ? "not whole" : "",
	].filter(Boolean);
	$(".meta").textContent = [sec(duration), ...parts].join(" · ");
	if (limited || damaged) {
		const { animations = 0, elements: more = 0, samples = 0 } = trace.dropped;
		$(".meta").title = [
			limited
				? `The recording hit its limits, so some of what moved isn't in it:${animations ? ` ${counted(animations, "more animation")} weren't kept;` : ""}${more ? ` ${counted(more, "more element")} moved without their frames;` : ""}${samples ? ` ${counted(samples, "more frame")} weren't measured;` : ""} record a shorter stretch to have all of it.`
				: "",
			damaged ? `The recording wasn't kept whole: ${counted(damaged, "part")} of it ${damaged === 1 ? "is" : "are"} left out, so some of what moved isn't here. Record again to have all of it.` : "",
		]
			.filter(Boolean)
			.join(" ");
	}
	const names = $(".names");
	const lanes = $(".lanes");
	const ruler = $(".ruler");
	const input = $("input");

	// --- The header: its controls on one line --------------------------------------------------------------------------

	/**
	 * Where the header's controls don't all fit on its line (a narrow window, or the easing card beside the panel),
	 * its words grow shorter a step at a time, in this order, each step keeping what the ones before took away (see the
	 * style), and they come back as there's room. No control goes: at its shortest it's a word or a sign, named in full
	 * to a screen reader and in its tooltip. What only tells goes instead: the summary (the lanes say what moved), the
	 * title (the panel is named for a screen reader), and at the narrowest the length (the ruler says it).
	 */
	const SHORTER = ["no-meta", "short-follow", "no-title", "short-again", "short-time", "tight", "short-versus", "shorter-follow", "no-total", "icon-again", "squeeze"];
	/** The least of the summary worth showing cut short: narrower than this, it goes. */
	const META_LEAST = 120;
	const head = $("header");
	const meta = $(".meta");
	const fits = () => {
		const end = head.getBoundingClientRect().right - parseFloat(getComputedStyle(head).paddingRight);
		if ($(".close").getBoundingClientRect().right > end + 0.5) return false;
		return head.classList.contains("no-meta") || meta.clientWidth >= Math.min(meta.scrollWidth, META_LEAST);
	};
	let fitWidth = -1;
	const fitHeader = () => {
		head.classList.remove(...SHORTER);
		for (const step of SHORTER) {
			if (fits()) break;
			head.classList.add(step);
		}
		fitWidth = head.clientWidth;
	};
	const timeNow = $(".time .now");
	// The time keeps the width of its longest (the recording's length) as it counts, 9.99 s to 10.00 s, so what fits
	// goes on fitting.
	timeNow.textContent = seconds(duration);
	timeNow.style.minWidth = `${timeNow.getBoundingClientRect().width}px`;
	$(".time .total").textContent = ` / ${sec(duration)}`;
	const headSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => head.clientWidth !== fitWidth && fitHeader());
	headSize?.observe(head);
	taken.push(() => headSize?.disconnect());

	// --- Films: a canvas's recorded frames, shown over it -------------------------------------------------------------

	const filmUrlOf = async (film) => {
		if (film.url) return film.url;
		film.url = (await kit.filmUrl?.(film.id)) ?? null;
		film.own = Boolean(film.url);
		return film.url;
	};
	/** The film at a moment of the recording: playing along while the review plays, else showing that frame. */
	const seekFilm = (film, at) => {
		const video = film.video;
		if (!video || !film.length) return;
		const target = clamp((at - film.startAt) / 1000, 0, Math.max(0, film.length - 0.02));
		const moving = Boolean(playing) && at >= film.startAt && target < film.length - 0.03;
		if (moving) {
			video.playbackRate = speed;
			if (video.paused) {
				video.currentTime = target;
				video.play().catch(() => {});
			} else if (Math.abs(video.currentTime - target) > 0.15) video.currentTime = target;
			return;
		}
		if (!video.paused) video.pause();
		if (Math.abs(video.currentTime - target) > 0.001) video.currentTime = target;
		else film.paint?.();
	};
	/** What makes a canvas look as it does on the page, copied to its film so the film looks the same there. */
	const LOOK = ["opacity", "filter", "mix-blend-mode", "mask-image", "-webkit-mask-image", "mask-size", "-webkit-mask-size", "mask-position", "-webkit-mask-position", "mask-repeat", "-webkit-mask-repeat", "clip-path", "border-radius", "transform", "transform-origin", "image-rendering"];
	/** How far the "Recorded" pill sits in from its canvas's corner. */
	const TAG_INSET = 8;
	/**
	 * The "Recorded" pill on a film: at its canvas's top right, inside what shows of the canvas (it keeps to the top of
	 * the screen while a tall canvas scrolls by, and goes with the canvas's bottom edge as that leaves). Hidden while
	 * the canvas is out of sight, or too small to hold it.
	 */
	const placeTag = (film) => {
		const { tag, element: canvas } = film;
		if (!tag) return;
		const box = canvas?.isConnected && film.length ? canvas.getBoundingClientRect() : null;
		const { width, height } = film.tagSize ?? { width: 70, height: 20 };
		// The window's width short of a scrollbar, where it has one.
		const across = document.documentElement.clientWidth || innerWidth;
		const inSight = box && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < across;
		if (!inSight || box.width < width + TAG_INSET * 2 || box.height < height + TAG_INSET * 2) {
			tag.style.display = "none";
			return;
		}
		const top = Math.min(Math.max(box.top, 0), box.bottom - height - TAG_INSET * 2) + TAG_INSET;
		const left = Math.max(Math.min(box.right, across) - width - TAG_INSET, box.left + TAG_INSET);
		Object.assign(tag.style, { display: "block", left: `${left + scrollX}px`, top: `${top + scrollY}px` });
	};
	/**
	 * A film in its canvas's place: just after it in the page, in the same stacking context, so what's drawn over the
	 * canvas (a heading over a starfield) stays over it. Placed by the canvas's own offsets, or its own top and left
	 * where it's positioned that way.
	 */
	const placeFilm = (film) => {
		placeTag(film);
		const canvas = film.element;
		const overlay = film.overlay;
		if (!overlay) return;
		if (!canvas?.isConnected || !film.length) {
			overlay.style.display = "none";
			if (film.tag) film.tag.style.display = "none";
			return;
		}
		const style = getComputedStyle(canvas);
		const positioned = style.position === "absolute" || style.position === "fixed";
		const set = positioned && style.top !== "auto" && style.left !== "auto"
			? { position: style.position, top: style.top, left: style.left, width: style.width, height: style.height }
			: { position: "absolute", top: `${canvas.offsetTop}px`, left: `${canvas.offsetLeft}px`, width: `${canvas.offsetWidth}px`, height: `${canvas.offsetHeight}px` };
		Object.assign(overlay.style, set, { display: "block", zIndex: style.position === "static" ? "auto" : style.zIndex });
	};
	const placeFilms = () => {
		for (const film of filmed) placeFilm(film);
	};
	const showFilm = async (film) => {
		if (film.video || !film.element) return;
		const canvas = film.element;
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.preload = "auto";
		// Best, the recorded frames are painted into the canvas itself (it keeps its place, styles and blending);
		// a canvas that can't be painted into (drawn from a worker) has them shown in its place instead.
		const kind = contextOf(canvas);
		const painter = kind ? painterFor(canvas, kind) : null;
		if (painter) {
			film.paint = () => painter(video);
			video.addEventListener("seeked", () => film.paint());
		} else {
			const look = getComputedStyle(canvas);
			const overlay = document.createElement("div");
			overlay.dataset.contextpen = "film";
			overlay.style.cssText = "display:none;pointer-events:none;margin:0;padding:0;border:0;";
			for (const property of LOOK) overlay.style.setProperty(property, look.getPropertyValue(property));
			video.style.cssText = "display:block;width:100%;height:100%;object-fit:fill;";
			overlay.append(video);
			canvas.after(overlay);
			film.overlay = overlay;
		}
		// Said on top, where the page's own layers can't cover it: these are the recorded frames.
		const tag = document.createElement("span");
		tag.dataset.contextpen = "film";
		tag.textContent = "Recorded";
		tag.style.cssText =
			"position:absolute;display:none;padding:2px 8px;border-radius:999px;background:rgba(0,0,0,.62);color:#fff;font:600 11px/16px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;pointer-events:none;z-index:2147482999;";
		kit.filmLayer?.(tag);
		// Its size, measured once (out of sight), so it's kept inside its canvas as it's placed each frame.
		if (tag.isConnected) {
			Object.assign(tag.style, { visibility: "hidden", display: "block" });
			if (tag.offsetWidth && tag.offsetHeight) film.tagSize = { width: tag.offsetWidth, height: tag.offsetHeight };
			Object.assign(tag.style, { visibility: "", display: "none" });
		}
		film.tag = tag;
		film.video = video;
		const url = await filmUrlOf(film);
		if (!url || !panel.isConnected) return;
		video.src = url;
		// A film that can't be read says so at once (its "error"), rather than after the whole wait.
		const settle = (name, ms) =>
			new Promise((resolve) => {
				video.addEventListener(name, resolve, { once: true });
				video.addEventListener("error", resolve, { once: true });
				setTimeout(resolve, ms);
			});
		await settle("loadedmetadata", 8000);
		// A file from MediaRecorder may not say how long it is: a seek far on makes the browser work it out.
		if (!video.error && !Number.isFinite(video.duration)) {
			video.currentTime = 1e7;
			await settle("seeked", 4000);
		}
		film.length = Number.isFinite(video.duration) ? video.duration : 0;
		if (!film.length || !panel.isConnected) return;
		// Shown in its place, the canvas steps aside for its film (still there to draw on) until the review closes. The
		// kit is told, so a stroke on it still reads the canvas and carries its frames.
		if (film.overlay) {
			film.opacity = { value: canvas.style.getPropertyValue("opacity"), priority: canvas.style.getPropertyPriority("opacity") };
			canvas.style.setProperty("opacity", "0", "important");
			kit.cover?.(canvas, true);
		}
		placeFilm(film);
		seekFilm(film, t);
		film.paint?.();
	};
	let following = null;
	const follow = () => {
		placeFilms();
		// While the review plays, each frame of a film is painted into its canvas as it comes.
		for (const film of filmed) if (film.paint && film.video && !film.video.paused) film.paint();
		following = ownFrame(follow);
	};

	/**
	 * A strip of a film's frames as a mark's frame: round a moment (`at`) or across a stretch, cut to what the mark
	 * covers if it says (`cut`), its stroke drawn on each frame.
	 */
	const attachStrip = async (film, mark, { at = null, from = null, to = null, cut = null, stroke = null, note = "", under = [] }) => {
		const url = await filmUrlOf(film);
		if (!url || !mark?.id) return;
		const times = stripTimes({ at, from, to, startAt: film.startAt, endAt: film.endAt });
		if (!times.length) return;
		// The films of the canvases under it that show through, drawn first on each frame.
		const layers = [];
		for (const one of under) {
			const layerUrl = await filmUrlOf(one);
			if (layerUrl) layers.push({ url: layerUrl, startAt: one.startAt, id: one.id });
		}
		const every = times.length > 1 ? Math.round((times.at(-1) - times[0]) / (times.length - 1)) : 0;
		const cutToMark = Boolean(cut && cut.width < 1);
		const beneath = layers.length ? ` with ${layers.length === 1 ? "the canvas" : `${layers.length} canvases`} under it` : "";
		const title = `${film.name}${beneath}, ${(times[0] / 1000).toFixed(2)}–${(times.at(-1) / 1000).toFixed(2)} s of the recording${every ? `, every ${every} ms` : ""}${cutToMark ? ", cut to the mark" : ""}`;
		const image = await filmPicture({ url, startAt: film.startAt, under: layers, background: kit.background?.() ?? null, times, at, cut, stroke, title, note }).catch(() => null);
		if (!image) return;
		await kit.frame?.(mark.id, image, { recording: id, canvas: film.id, ...(layers.length ? { under: layers.map((one) => one.id) } : {}), from: times[0], to: times.at(-1), every, count: times.length, cut: cutToMark });
	};

	/**
	 * A stroke on a filmed canvas while reviewing (the top one of `canvases`, the others under it, showing through):
	 * its strip, round the moment it's at. Null for a canvas not filmed.
	 */
	const stripFor = (canvases, mark, { tool, local, size }) => {
		const [canvas, ...below] = Array.isArray(canvases) ? canvases : [canvases];
		const film = filmed.find((one) => one.element === canvas);
		if (!film) return null;
		const under = below.map((element) => filmed.find((one) => one.element === element)).filter(Boolean).reverse();
		const region = (mark.targets ?? []).find((target) => target.region)?.region ?? null;
		const stroke = size?.width && size?.height && local?.length ? { tool, points: local.map((point) => ({ x: point.x / size.width, y: point.y / size.height })) } : null;
		return attachStrip(film, mark, { at: mark.recording?.at ?? t, cut: cutOf(region), stroke, note: mark.note ?? "", under });
	};

	// --- Replaying: the recorded animations again, on their own elements, paused at a moment -------------------------

	const clones = [];
	const scripted = new Map();
	let replaying = false;
	const startReplay = () => {
		if (replaying) return;
		replaying = true;
		// Each run of each animation (a transition turned back is one with runs), in the order they started.
		const plays = trace.animations
			.flatMap((animation, index) => {
				const element = playedOn(index);
				return runsOf(animation).map((run) => ({ run, element }));
			})
			.sort((a, b) => a.run.start - b.run.start);
		// What each element's clones animate so far, by pseudo-element and property. Only the first to animate one shows
		// its start before it begins; a later one (a hover's way back) waits for its own start, so the page shows as it
		// was before it, not as the later one starts.
		const filled = new Map();
		for (const { run, element } of plays) {
			// One that follows the scroll shows as the page is scrolled now: it isn't played in time.
			if (run.scroll || !element?.isConnected || !run.keyframes?.length || !run.duration) continue;
			const keys = [...new Set(run.keyframes.flatMap((frame) => Object.keys(frame.props ?? {})))].map((prop) => `${run.pseudo ?? ""}|${prop}`);
			if (!filled.has(element)) filled.set(element, new Set());
			const done = filled.get(element);
			const first = keys.some((key) => !done.has(key));
			for (const key of keys) done.add(key);
			try {
				const clone = element.animate(
					run.keyframes.map((frame) => ({ offset: frame.offset, easing: frame.easing, ...frame.props })),
					{
						duration: run.duration,
						delay: run.delay,
						endDelay: run.endDelay,
						iterations: run.iterations === "infinite" ? Infinity : run.iterations,
						direction: run.direction,
						easing: run.easing,
						fill: first ? "both" : "forwards",
						...(run.pseudo ? { pseudoElement: run.pseudo } : {}),
					}
				);
				clone.id = REPLAY;
				clone.pause();
				clones.push({ clone, start: run.start });
			} catch {
				// Keyframes this browser won't take back: that one shows as it is now.
			}
		}
		// What a script moved, set again from how it was measured: its transform and opacity, its own translate, rotate
		// and scale set aside meanwhile (the measured transform has them in it).
		for (const id of trace.scripted) {
			const element = elementOn(id);
			const samples = elements.get(id)?.samples;
			if (!element?.isConnected || !samples?.length) continue;
			const { transform, opacity, translate, rotate, scale } = element.style;
			scripted.set(element, { samples, transform, opacity, translate, rotate, scale });
		}
	};
	const seekReplay = (t) => {
		startReplay();
		scrollAsRecorded(t);
		for (const film of filmed) seekFilm(film, t);
		for (const { clone, start } of clones) clone.currentTime = t - start;
		for (const [element, { samples }] of scripted) {
			let sample = samples[0];
			for (const one of samples) if (one[0] <= t) sample = one;
			const [, tx, ty, scale, rotate, opacity, , , , , scaleY = scale] = sample;
			Object.assign(element.style, { translate: "none", rotate: "none", scale: "none" });
			element.style.transform = `translate(${tx}px, ${ty}px) rotate(${rotate}deg) scale(${scale}, ${scaleY})`;
			element.style.opacity = String(opacity);
		}
	};
	const stopReplay = () => {
		for (const { clone } of clones) clone.cancel();
		clones.length = 0;
		for (const [element, { transform, opacity, translate, rotate, scale }] of scripted) {
			Object.assign(element.style, { transform, opacity, translate, rotate, scale });
		}
		scripted.clear();
		replaying = false;
	};

	// --- The timeline ------------------------------------------------------------------------------------------------

	const xOf = (t) => `${(clamp(t, 0, duration) / duration) * 100}%`;
	const timeAt = (clientX) => {
		const box = lanes.getBoundingClientRect();
		return clamp((clientX - box.left) / box.width, 0, 1) * duration;
	};
	/** The ruler's times: at most twelve, and no closer than their words have room for in its width. */
	let rulerWidth = 0;
	const drawRuler = () => {
		const width = ruler.clientWidth;
		if (width === rulerWidth && ruler.children.length) return;
		rulerWidth = width;
		const most = Math.min(12, Math.max(2, Math.floor((width || 760) / 64)));
		const step = [50, 100, 250, 500, 1000, 2000, 5000, 10_000, 30_000].find((one) => duration / one <= most) ?? 60_000;
		ruler.replaceChildren();
		for (let at = 0; at <= duration + 1; at += step) ruler.append(Object.assign(document.createElement("span"), { textContent: `${(at / 1000).toFixed(step < 1000 ? 2 : 0)} s`, style: `left: ${xOf(at)}` }));
		// The last mark near the end sits left of its tick, inside the ruler.
		const lastTick = ruler.lastElementChild;
		if (lastTick && ruler.children.length > 1 && (Math.floor(duration / step) * step) / duration > 0.92) lastTick.classList.add("last");
	};
	drawRuler();
	// A narrower panel (a narrower window, the easing card beside it) has fewer times on its ruler.
	const rulerSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => drawRuler());
	rulerSize?.observe(ruler);
	taken.push(() => rulerSize?.disconnect());

	// A lane for each element that moved: its animations, or how a script moved it. One with no slot for its frames
	// has a lane by its selector, named as the recording named it.
	const laneOf = new Map();
	const laneKey = (animation) => animation.element ?? (animation.target ? `target:${animation.target.selector}` : "an element");
	const whoOf = (key, animation = null) => elements.get(key) ?? (animation?.element ? null : animation?.target) ?? null;
	const laneFor = (key, animation = null) => {
		if (laneOf.has(key)) return laneOf.get(key);
		const element = whoOf(key, animation);
		const name = Object.assign(document.createElement("div"), { textContent: element ? element.name.replace(/^the /, "") : "an element", title: element ? `${element.name} (${element.selector})` : "" });
		names.append(name);
		const lane = Object.assign(document.createElement("div"), { className: "lane" });
		lanes.append(lane);
		laneOf.set(key, lane);
		return lane;
	};
	const clipEls = [];
	// What started, ended or moved comes first; an element that only loops on in the background, as the page does
	// all the time, goes last, as the words say it.
	const settled = settledAt(trace);
	const loopsOnly = new Set(
		trace.animations
			.map(laneKey)
			.filter((key) => !trace.scripted.includes(key) && trace.animations.every((animation) => laneKey(animation) !== key || isBackgroundLoop(animation, settled)))
	);
	// A clip for each run: a transition turned back or run again shows each time it went.
	const addClip = (animation, index) => {
		const lane = laneFor(laneKey(animation), animation);
		runsOf(animation).forEach((run, at) => {
			const clip = document.createElement("div");
			const end = run.end ?? duration;
			clip.className = `clip ${run.scroll ? "scroll" : run.kind}${run.end === null && !run.scroll ? " running" : ""}`;
			// From when it's seen to move: a delay before it is in its timing.
			const begins = Math.min(beginsAt(run), end);
			Object.assign(clip.style, { left: xOf(begins), width: `calc(${xOf(end)} - ${xOf(begins)})` });
			clip.textContent = run.scroll ? `${run.name || run.site?.fn || run.site?.within || "animation"} · follows scroll` : animationLabel(run);
			clip.title = `${run.kind === "css-transition" ? `transition of ${run.name}` : run.name || "animation"}${at ? `, again (${at + 1} of ${runsOf(animation).length})` : ""}: ${timingWords(run)}`;
			clip.tabIndex = 0;
			clip.setAttribute("role", "button");
			clip.dataset.index = String(index);
			clip.dataset.run = String(at);
			lane.append(clip);
			clipEls.push(clip);
		});
	};
	trace.animations.forEach((animation, index) => !loopsOnly.has(laneKey(animation)) && addClip(animation, index));
	// What a script moved: a clip from its first frame to its last, chosen as an animation's is.
	const scriptClips = [];
	for (const elementId of trace.scripted) {
		const samples = elements.get(elementId)?.samples ?? [];
		if (samples.length < 2) continue;
		const clip = document.createElement("div");
		clip.className = "clip script";
		Object.assign(clip.style, { left: xOf(samples[0][0]), width: `calc(${xOf(samples.at(-1)[0])} - ${xOf(samples[0][0])})` });
		clip.textContent = "moved by a script";
		clip.title = `${elements.get(elementId).name}: moved by a script, ${sec(samples[0][0])}–${sec(samples.at(-1)[0])}. Choose it to comment on how it moved.`;
		clip.tabIndex = 0;
		clip.setAttribute("role", "button");
		clip.dataset.element = elementId;
		laneFor(elementId).append(clip);
		scriptClips.push(clip);
	}
	// A lane for each canvas filmed: what's drawn in it isn't in the layout, so it's shown as frames.
	for (const film of filmed) {
		names.append(Object.assign(document.createElement("div"), { textContent: `${film.name.replace(/^the /, "")} (frames)`, title: `${film.name} (${film.selector}): what's drawn in it, filmed` }));
		const lane = Object.assign(document.createElement("div"), { className: "lane" });
		const clip = document.createElement("div");
		clip.className = "clip film";
		Object.assign(clip.style, { left: xOf(film.startAt), width: `calc(${xOf(film.endAt)} - ${xOf(film.startAt)})` });
		clip.textContent = "filmed";
		clip.title = `${film.name}: filmed ${sec(film.startAt)}–${sec(film.endAt)}. Choose it to comment on its frames, or draw on it at a moment.`;
		clip.dataset.film = film.id;
		clip.tabIndex = 0;
		clip.setAttribute("role", "button");
		lane.append(clip);
		lanes.append(lane);
	}
	// A three.js scene's own motion: a lane for each animation clip that played, and each object that moved.
	const threeLane = (name, title, clip) => {
		names.append(Object.assign(document.createElement("div"), { textContent: name, title }));
		const lane = Object.assign(document.createElement("div"), { className: "lane" });
		clip.tabIndex = 0;
		clip.setAttribute("role", "button");
		lane.append(clip);
		lanes.append(lane);
	};
	threeClips.forEach((one, index) => {
		const clip = Object.assign(document.createElement("div"), { className: "clip three-clip", textContent: `${one.name} · ${(one.duration / 1000).toFixed(2)} s` });
		Object.assign(clip.style, { left: xOf(one.from), width: `calc(${xOf(Math.max(one.to, one.from + 40))} - ${xOf(one.from)})` });
		clip.dataset.three = `clip:${index}`;
		threeLane(`clip "${one.name}" (${one.root})`, `three.js animation clip "${one.name}" on ${one.root}: ${one.loop}`, clip);
	});
	threeObjects.forEach((one, index) => {
		const first = one.samples[0]?.[0] ?? 0;
		const last = one.samples.at(-1)?.[0] ?? first;
		const clip = Object.assign(document.createElement("div"), { className: "clip three-moved", textContent: "moved" });
		Object.assign(clip.style, { left: xOf(first), width: `calc(${xOf(Math.max(last, first + 40))} - ${xOf(first)})` });
		clip.dataset.three = `object:${index}`;
		threeLane(`${one.kind} ${one.name}`, `the three.js ${one.kind} ${one.name}${one.detail ? ` (${one.detail})` : ""}`, clip);
	});
	trace.animations.forEach((animation, index) => loopsOnly.has(laneKey(animation)) && addClip(animation, index));
	if (trace.longFrames.length || trace.shifts.length) {
		names.append(Object.assign(document.createElement("div"), { textContent: "Slow frames, shifts", title: "Red: a frame the browser took too long over. Amber: the layout shifted." }));
		const lane = Object.assign(document.createElement("div"), { className: "lane" });
		for (const frame of trace.longFrames) lane.append(Object.assign(document.createElement("span"), { className: "tick slow", title: `${sec(frame.at)}: a frame took ${Math.round(frame.duration)} ms`, style: `left: ${xOf(frame.at)}` }));
		for (const shift of trace.shifts) lane.append(Object.assign(document.createElement("span"), { className: "tick shift", title: `${sec(shift.at)}: the layout shifted`, style: `left: ${xOf(shift.at)}` }));
		lanes.append(lane);
	}
	if (!trace.animations.length && !trace.scripted.length && !filmed.length && !threeClips.length && !threeObjects.length) {
		lanes.append(Object.assign(document.createElement("div"), { className: "empty", textContent: "Nothing moved while recording. Record from the page's start, or press Record and then do what moves." }));
	}
	const selection = Object.assign(document.createElement("div"), { className: "selection", hidden: true });
	const playhead = Object.assign(document.createElement("div"), { className: "playhead" });
	lanes.append(selection, playhead);

	// --- Where it is, and what's chosen ------------------------------------------------------------------------------

	let t = 0;
	let chosen = null;
	const show = () => {
		playhead.style.left = xOf(t);
		timeNow.textContent = seconds(t);
	};
	const seek = (next) => {
		trial?.cancel();
		trial = null;
		t = clamp(next, 0, duration);
		seekReplay(t);
		show();
	};
	/** What's chosen, in words: what it's on (`name`) and what it is; with nothing chosen, what to do. */
	const describeChoice = () => {
		if (!chosen) return { name: "", words: "Select a stretch or an animation, or draw on the page at this moment" };
		const range = `${sec(chosen.from)}–${sec(chosen.to)}`;
		if (chosen.animation !== undefined) {
			const animation = runAt(chosen.animation, chosen.run);
			return { name: whoOf(laneKey(animation), animation)?.name ?? "an element", words: ` · ${animationLabel(animation)} · ${range}` };
		}
		if (chosen.element) return { name: elements.get(chosen.element)?.name ?? "an element", words: ` · moved by a script · ${range}` };
		const three = threeOf(chosen);
		if (three) return { name: three.label, words: ` · ${three.kind === "clip" ? "3D clip" : "moved"} · ${range}` };
		const film = filmed.find((one) => one.id === chosen.film);
		if (film) return { name: film.name, words: ` · frames · ${range}` };
		return { name: range, words: "" };
	};
	/**
	 * The line by the comment box: what's chosen, its name in bold and cut short (all of it in the line's title). Made
	 * of text, so a name from the page shows as its words, never as markup.
	 */
	const sayChoice = () => {
		const { name, words } = describeChoice();
		const what = $(".what");
		what.replaceChildren(...(name ? [Object.assign(document.createElement("b"), { textContent: short(name, 40) })] : []), words);
		what.title = name ? `${name}${words}` : "";
	};
	const choose = (next) => {
		chosen = next;
		selection.hidden = !chosen;
		if (chosen) Object.assign(selection.style, { left: xOf(chosen.from), width: `calc(${xOf(chosen.to)} - ${xOf(chosen.from)})` });
		for (const clip of clipEls) clip.classList.toggle("chosen", chosen?.animation === Number(clip.dataset.index) && (chosen.run ?? 0) === Number(clip.dataset.run ?? 0));
		for (const clip of scriptClips) clip.classList.toggle("chosen", Boolean(chosen?.element) && chosen.element === clip.dataset.element);
		sayChoice();
		if (chosen?.animation === undefined) closeEditor();
		if (chosen) input.focus({ preventScroll: true });
	};
	/** A three.js clip or object chosen on the timeline: what it is, its words, and the canvas it's drawn in. */
	const threeOf = (choice) => {
		if (!choice?.three) return null;
		const [kind, at] = choice.three.split(":");
		const item = kind === "clip" ? threeClips[Number(at)] : threeObjects[Number(at)];
		if (!item) return null;
		return kind === "clip"
			? { kind, item, label: `clip "${item.name}"`, words: `the three.js animation clip "${item.name}" on ${item.root}` }
			: { kind, item, label: `${item.kind} ${item.name}`, words: `the three.js ${item.kind} ${item.name} [thing:${item.id}]` };
	};
	const chooseThree = (key) => {
		const [kind, at] = key.split(":");
		const item = kind === "clip" ? threeClips[Number(at)] : threeObjects[Number(at)];
		if (!item) return;
		const from = kind === "clip" ? item.from : (item.samples[0]?.[0] ?? 0);
		const to = kind === "clip" ? item.to : (item.samples.at(-1)?.[0] ?? from);
		choose({ from, to: Math.max(to, from + 40), three: key });
		seek(from);
	};
	const chooseFilm = (filmId) => {
		const film = filmed.find((one) => one.id === filmId);
		if (!film) return;
		choose({ from: film.startAt, to: film.endAt, film: film.id });
		seek(film.startAt);
	};
	/** One run of an animation, as an animation: the first, or a later time a transition went. */
	const runAt = (index, run = 0) => {
		const runs = runsOf(trace.animations[index]);
		return runs[run] ?? runs[0];
	};
	/** Whether scrolling the page leaves an element where it is on the screen: it, or a box it's in, is fixed. */
	const fixedOnScreen = (element) => {
		for (let at = element; at instanceof Element; at = at.parentElement ?? at.getRootNode?.().host) {
			if (getComputedStyle(at).position === "fixed") return true;
		}
		return false;
	};
	/**
	 * What was chosen, in sight above the panel, where it's out of sight. Scrolled to, the page stops following the
	 * recording's scroll, which would take it away again at the next moment shown (Follow brings that back). Where the
	 * page can't take it nearer (a page too short to scroll), the page stays as the recording had it.
	 */
	const bringIntoSight = (element) => {
		if (!element?.isConnected) return;
		const box = element.getBoundingClientRect();
		const shown = box.bottom >= 0 && box.top <= panel.getBoundingClientRect().top - 16;
		if (shown || (!box.width && !box.height) || fixedOnScreen(element)) return;
		// Where it takes the page, tried at once and put back before anything is drawn; then the page glides there.
		const from = { x: scrollX, y: scrollY };
		element.scrollIntoView({ block: "center", behavior: "instant" });
		const to = { x: scrollX, y: scrollY };
		if (Math.abs(to.x - from.x) < 1 && Math.abs(to.y - from.y) < 1) return;
		window.scrollTo({ left: from.x, top: from.y, behavior: "instant" });
		letScrollGo();
		window.scrollTo({ left: to.x, top: to.y, behavior: "smooth" });
	};
	const chooseAnimation = (index, run = 0) => {
		const animation = runAt(index, run);
		const to = animation.end ?? duration;
		const from = Math.min(beginsAt(animation), to);
		choose({ from, to, animation: index, run });
		seek(from);
		openEditor(index, run);
		bringIntoSight(playedOn(index));
	};
	/** What a script moved, chosen: from its first frame to its last. */
	const chooseScripted = (elementId) => {
		const samples = elements.get(elementId)?.samples ?? [];
		if (samples.length < 2) return;
		const from = samples[0][0];
		choose({ from, to: Math.max(samples.at(-1)[0], from + 40), element: elementId });
		seek(from);
		bringIntoSight(elementOn(elementId));
	};

	// --- Playing -----------------------------------------------------------------------------------------------------

	let speed = 1;
	let playing = null;
	const play = () => {
		if (playing) return pause();
		const from = chosen ? chosen.from : t >= duration - 1 ? 0 : t;
		const until = chosen ? chosen.to : duration;
		seek(from);
		let last = performance.now();
		$(".play").textContent = "❚❚";
		$(".play").setAttribute("aria-label", "Pause");
		const frame = (now) => {
			if (!playing) return;
			seek(t + (now - last) * speed);
			last = now;
			if (t >= until) return pause();
			playing = ownFrame(frame);
		};
		playing = ownFrame(frame);
	};
	const pause = () => {
		if (playing) cancelOwnFrame(playing);
		playing = null;
		for (const film of filmed) film.video?.pause();
		$(".play").textContent = "▶";
		$(".play").setAttribute("aria-label", "Play");
	};

	// --- Pointing, choosing, commenting ------------------------------------------------------------------------------

	let drag = null;
	lanes.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		// A drag across the timeline picks a stretch, not the words on the ruler.
		event.preventDefault();
		pause();
		const clip = event.target.closest?.(".clip[data-index]");
		const filmClip = event.target.closest?.(".clip[data-film]");
		const threeClip = event.target.closest?.(".clip[data-three]");
		const scriptClip = event.target.closest?.(".clip[data-element]");
		const onRuler = event.target.closest?.(".ruler");
		lanes.setPointerCapture(event.pointerId);
		drag = { x: event.clientX, from: timeAt(event.clientX), clip, filmClip, threeClip, scriptClip, onRuler };
		if (onRuler) seek(drag.from);
	});
	lanes.addEventListener("pointermove", (event) => {
		if (!drag) return;
		const at = timeAt(event.clientX);
		if (drag.onRuler) return seek(at);
		if (Math.abs(event.clientX - drag.x) < 4) return;
		drag.moved = true;
		choose({ from: Math.min(drag.from, at), to: Math.max(drag.from, at) });
		seek(at);
	});
	lanes.addEventListener("pointerup", (event) => {
		const done = drag;
		drag = null;
		if (!done || done.onRuler || done.moved) return;
		if (done.clip) chooseAnimation(Number(done.clip.dataset.index), Number(done.clip.dataset.run ?? 0));
		else if (done.filmClip) chooseFilm(done.filmClip.dataset.film);
		else if (done.threeClip) chooseThree(done.threeClip.dataset.three);
		else if (done.scriptClip) chooseScripted(done.scriptClip.dataset.element);
		else {
			choose(null);
			seek(timeAt(event.clientX));
		}
	});
	for (const clip of lanes.querySelectorAll(".clip[data-three]")) {
		clip.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			chooseThree(clip.dataset.three);
		});
	}
	for (const clip of lanes.querySelectorAll(".clip[data-film]")) {
		clip.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			chooseFilm(clip.dataset.film);
		});
	}
	for (const clip of scriptClips) {
		clip.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			chooseScripted(clip.dataset.element);
		});
	}
	for (const clip of clipEls) {
		clip.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			chooseAnimation(Number(clip.dataset.index), Number(clip.dataset.run ?? 0));
		});
	}
	$(".play").addEventListener("click", play);
	$(".speed").addEventListener("click", () => {
		speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
		$(".speed").textContent = speed === 1 ? "1×" : speed === 0.5 ? "½×" : "¼×";
	});
	$(".again").addEventListener("click", () => {
		close();
		onRecordAgain?.();
	});
	$(".close").addEventListener("click", () => close());
	$(".follow").addEventListener("click", () => {
		followScroll = true;
		$(".follow").hidden = true;
		fitHeader();
		scrollAsRecorded(t);
	});

	/** A comment on what's chosen: a mark with the stretch (or the animation's element) of this recording. */
	const commit = async (sendNow) => {
		if (!chosen) {
			kit.toast("Select a stretch or an animation first");
			return;
		}
		// What's commented on, and the comment, as they are now: while the mark is on its way the person may choose
		// something else, or nothing, and write the next comment.
		const choice = chosen;
		const note = input.value.trim();
		const stretch = { from: choice.from, to: choice.to };
		const animation = choice.animation !== undefined ? runAt(choice.animation, choice.run) : null;
		// What a script moved, chosen by its clip, is named as an animation's element is.
		const scriptedElement = choice.element ? (elements.get(choice.element) ?? null) : null;
		const element = animation ? whoOf(laneKey(animation), animation) : scriptedElement;
		const range = `${sec(stretch.from)}–${sec(stretch.to)}`;
		const named = animation?.name || animation?.site?.fn || animation?.site?.within;
		const three = threeOf(choice);
		// A canvas's frames go with a comment on its lane (or a 3D clip's or object's in it), or on a stretch while it
		// was filmed; not with one on an element's own motion.
		const film =
			animation || scriptedElement
				? null
				: (filmed.find((one) => one.id === choice.film) ??
					(three ? filmOfCanvas(three.item.canvas) : null) ??
					filmed.find((one) => one.startAt < stretch.to && one.endAt > stretch.from));
		const what = three
			? `${three.words} (${range} of the recording)`
			: animation
				? `the ${animation.kind === "css-transition" ? `transition of ${animation.name}` : `animation${named ? ` "${named}"` : ""}`} on ${element?.name ?? "an element"} (${range} of the recording)`
				: scriptedElement
					? `how a script moved ${scriptedElement.name} (${range} of the recording)`
					: choice.film && film
						? `what's drawn in ${film.name} (${range} of the recording)`
						: `${range} of the recording`;
		const on = element?.selector ?? three?.item.canvas ?? (choice.film ? film?.selector : null) ?? null;
		// Taken at once: the box is clear for the next comment, and a second Enter doesn't make the mark again.
		input.value = "";
		choose(null);
		const mark = await kit.addMark(
			{
				kind: "recording",
				reading: `commented on ${what}`,
				context: `commented on ${what}`,
				...(note ? { note } : {}),
				recording: { id, from: Math.round(stretch.from), to: Math.round(stretch.to), ...(on ? { selector: on } : {}) },
				targets: on ? [{ selector: on }] : [],
			},
			{ edit: false }
		);
		drawPins();
		// Its frames before it goes, so Claude has them with it.
		if (film && mark?.id) await attachStrip(film, mark, { ...stretch, note });
		if (sendNow && mark?.id) kit.send([mark.id]);
	};
	$("form").addEventListener("submit", (event) => {
		event.preventDefault();
		commit(false);
	});
	input.addEventListener("keydown", (event) => {
		event.stopPropagation();
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			commit(true);
		} else if (event.key === "Escape") {
			event.preventDefault();
			input.value = "";
			choose(null);
		}
	});

	// --- Its easing: as it played, as it is, and as the person wants it ---------------------------------------------

	let editor = null;
	let trial = null;
	let other = null;
	const closeEditor = () => {
		editor?.destroy();
		editor = null;
	};
	/** How a run of an animation moved in the recording it's compared with: the same run of the same animation then. */
	const beforeOf = (index, run = 0) => {
		const same = other ? sameAnimationIn(other.trace, trace, trace.animations[index]) : null;
		const then = same ? runsOf(same)[run] : null;
		return then ? motionOf(other.trace, then) : null;
	};
	/** Plays one animation on its element: as it is (no curve), or with a curve and duration of the person's. */
	const tryOn = (index, run, bezier, ms) => {
		pause();
		const animation = runAt(index, run);
		const element = playedOn(index);
		if (!element?.isConnected || !animation.keyframes?.length) {
			kit.toast("That element isn't on the page now");
			return;
		}
		trial?.cancel();
		try {
			const frames = animation.keyframes.map((frame) => ({ offset: frame.offset, ...frame.props, easing: bezier ? "linear" : frame.easing }));
			trial = element.animate(frames, {
				duration: bezier ? ms : animation.duration,
				easing: bezier ? bezierText(bezier) : animation.easing,
				fill: "both",
				...(animation.pseudo ? { pseudoElement: animation.pseudo } : {}),
			});
		} catch {
			return;
		}
		// It holds its last frame, the curve tried, until the recording is scrubbed or played again.
		trial.id = REPLAY;
	};
	/** The person's curve and duration for an animation: a mark that says them in numbers, beside what it is now. */
	const askEasing = async (index, run, bezier, ms) => {
		const animation = runAt(index, run);
		const element = whoOf(laneKey(animation), animation);
		const named = animation.name || animation.site?.fn || animation.site?.within;
		const which = animation.kind === "css-transition" ? `the transition of ${animation.name}` : `the animation${named ? ` "${named}"` : ""}`;
		const moved = motionOf(trace, animation);
		const nowWords = `${easingOf(animation)} over ${Math.round(animation.duration)} ms${moved && moved.overshoot >= 0.01 ? `, ${Math.round(moved.overshoot * 100)}% past its end` : ""}`;
		const wants = `wants ${which} on ${element?.name ?? "an element"} to ease as ${bezierText(bezier)} over ${ms} ms`;
		const note = input.value.trim();
		const to = animation.end ?? duration;
		// The comment goes with the curve: the box is clear at once for the next.
		input.value = "";
		const mark = await kit.addMark(
			{
				kind: "recording",
				reading: wants,
				context: `${wants} (now: ${nowWords})`,
				...(note ? { note } : {}),
				recording: { id, from: Math.round(Math.min(beginsAt(animation), to)), to: Math.round(to), ...(element ? { selector: element.selector } : {}) },
				targets: element ? [{ selector: element.selector }] : [],
			},
			{ edit: false }
		);
		drawPins();
		if (mark?.id) kit.toast("Added: your curve, for Claude");
	};
	const openEditor = (index, run = 0) => {
		closeEditor();
		const animation = runAt(index, run);
		if (!animation.keyframes?.length || animation.scroll) return;
		const element = whoOf(laneKey(animation), animation);
		const now = (animation.keyframes?.length ?? 0) <= 2 ? bezierOf(easingOf(animation)) : null;
		editor = createEasingEditor({
			host: panel,
			title: `${animationLabel(animation)} · ${element?.name.replace(/^the /, "") ?? ""}`,
			motion: motionOf(trace, animation),
			now,
			duration: animation.duration || 300,
			onTry: (bezier, ms) => tryOn(index, run, bezier, ms),
			onAsk: (bezier, ms) => askEasing(index, run, bezier, ms),
			onClose: () => {
				// Closed from inside it (its ✕, Esc): the focus goes on to the comment box, not off the review.
				const inside = Boolean(editor?.element.contains(root.activeElement));
				closeEditor();
				if (inside) input.focus({ preventScroll: true });
			},
		});
		// A hover's way back beside its way back then, not its way in.
		editor.setBefore(beforeOf(index, run));
	};

	// --- Another recording of the page, behind this one: what changed --------------------------------------------------

	const ghosts = [];
	const showVersus = async (otherId) => {
		for (const ghost of ghosts) ghost.remove();
		ghosts.length = 0;
		other = null;
		$(".diff").hidden = true;
		$(".versus").classList.remove("on");
		if (!otherId) {
			editor?.setBefore(null);
			// The panel shrank (no comparison, no lanes as they were): the easing card may fit above it again.
			editor?.place?.();
			return;
		}
		const found = await kit.recording(otherId);
		const theirTrace = soundTrace(found?.trace);
		if (!theirTrace) {
			kit.toast("That recording is gone");
			return;
		}
		const kept = { ...found, trace: theirTrace };
		other = kept;
		// Its pill, a sign where the header is narrow, shows a comparison is on.
		$(".versus").classList.add("on");
		const theirs = new Map((kept.trace.elements ?? []).map((element) => [element.id, element]));
		const laneBySelector = new Map([...laneOf].map(([key, lane]) => [elements.get(key)?.selector ?? (key.startsWith("target:") ? key.slice(7) : null), lane]));
		for (const animation of kept.trace.animations ?? []) {
			const element = theirs.get(animation.element) ?? animation.target;
			let lane = laneBySelector.get(element?.selector);
			if (!lane) {
				// What moved then and not now: a lane of its own, named as it was.
				const name = Object.assign(document.createElement("div"), { className: "ghost-name", textContent: `${(element?.name ?? "an element").replace(/^the /, "")} (before)` });
				names.append(name);
				lane = Object.assign(document.createElement("div"), { className: "lane" });
				lanes.insertBefore(lane, selection);
				laneBySelector.set(element?.selector, lane);
				ghosts.push(name, lane);
			}
			// Each time it went then, as each time it goes now has a clip of its own.
			for (const run of runsOf(animation)) {
				const end = Math.min(run.end ?? kept.trace.duration, duration);
				const begins = Math.min(beginsAt(run), end);
				const ghost = Object.assign(document.createElement("div"), { className: "clip ghost", textContent: animationLabel(run), title: `Before: ${timingWords(run)}` });
				Object.assign(ghost.style, { left: xOf(begins), width: `calc(${xOf(end)} - ${xOf(begins)})` });
				lane.prepend(ghost);
				ghosts.push(ghost);
			}
		}
		const changed = diffTraces(kept.trace, trace);
		const when = new Date(kept.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
		const diff = $(".diff");
		diff.hidden = false;
		// One line: what changed alike (the same element's same animation, run again) is said once, with how many. Made
		// of text, as the line by the comment box is: the names in it are the page's.
		const alike = new Map();
		for (const line of changed) alike.set(line, (alike.get(line) ?? 0) + 1);
		diff.replaceChildren(
			Object.assign(document.createElement("b"), { textContent: `Since ${when}:` }),
			" ",
			changed.length ? [...alike].map(([line, count]) => `${line.replace(/^- /, "")}${count > 1 ? ` (×${count})` : ""}`).join(" · ") : "nothing in the motion changed"
		);
		diff.title = changed.join("\n");
		// The panel grew (this line, the lanes as they were): the easing card above it is placed again.
		editor?.place?.();
		if (editor && chosen?.animation !== undefined) editor.setBefore(beforeOf(chosen.animation, chosen.run));
	};
	const versusMenu = $(".versus select");
	versusMenu.addEventListener("change", () => showVersus(versusMenu.value || null));
	kit.recordings?.().then((list) => {
		const others = (list ?? []).filter((one) => one.id !== id);
		if (!others.length || !panel.isConnected) return;
		versusMenu.append(new Option("Compare with…", ""));
		for (const one of others) {
			const when = new Date(one.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
			versusMenu.append(new Option(`${when} · ${sec(one.duration)}${one.by === "claude" ? " · Claude's" : ""}`, one.id));
		}
		$(".versus").hidden = false;
		fitHeader();
		if (versus && others.some((one) => one.id === versus)) {
			versusMenu.value = versus;
			showVersus(versus);
		}
	});

	/**
	 * This recording's marks, as pins above their place: each a button that goes to its moment (a click, Enter or
	 * Space). Kept from one look at the marks to the next and changed only where its mark did, so its title can be read
	 * and the focus stays on it.
	 */
	const pins = new Map();
	const drawPins = () => {
		const kept = new Set();
		for (const { mark } of kit.marks()) {
			if (mark.recording?.id !== id || !mark.id) continue;
			kept.add(mark.id);
			let pin = pins.get(mark.id);
			if (!pin) {
				pin = Object.assign(document.createElement("button"), { type: "button" });
				// Not the start of a drag across the timeline: its own click.
				pin.addEventListener("pointerdown", (event) => event.stopPropagation());
				pin.addEventListener("click", (event) => seek(Number(event.currentTarget.dataset.at)));
				lanes.append(pin);
				pins.set(mark.id, pin);
			}
			const at = mark.recording.at ?? mark.recording.from ?? 0;
			const resolved = mark.status === "resolved";
			const words = mark.note || mark.reading || "";
			// Said the same to the eye (its title) as to a screen reader (its name), so it isn't read out twice.
			const label = `Mark ${mark.n}${resolved ? ", resolved" : ""}${words ? `: ${words}` : ""}`;
			const looks = {
				className: `pin ${mark.author}${resolved ? " resolved" : ""}`,
				textContent: resolved ? "✓" : String(mark.n),
				title: label,
			};
			for (const [key, value] of Object.entries(looks)) if (pin[key] !== value) pin[key] = value;
			if (pin.getAttribute("aria-label") !== label) pin.setAttribute("aria-label", label);
			if (pin.dataset.at !== String(at)) {
				pin.dataset.at = String(at);
				pin.style.left = xOf(at);
			}
		}
		for (const [markId, pin] of pins) {
			if (kept.has(markId)) continue;
			pin.remove();
			pins.delete(markId);
		}
	};
	// The kit's marks change as Claude answers and as marks are made, erased or resolved elsewhere: looked at again.
	const pinTimer = setInterval(drawPins, 600);
	taken.push(() => clearInterval(pinTimer));

	/** How near a moment what moved counts as moving at it: as near as the words for a mark at a moment look. */
	const NEAR = 60;
	const near = (from, to, at) => from <= at + NEAR && to >= at - NEAR;
	/**
	 * Whether a recorded element's frames changed round a moment: a script, or its layout, moved it then. Where one
	 * that sticks as the page scrolls is on the page doesn't count: it stays put on the screen.
	 */
	const movedNear = (element, at) => {
		const samples = element.samples ?? [];
		for (let index = 1; index < samples.length; index += 1) {
			if (Math.abs(samples[index][0] - at) > NEAR) continue;
			const before = samples[index - 1];
			if (samples[index].some((value, column) => column > 0 && !(element.sticky && (column === 6 || column === 7)) && Math.abs(value - before[column]) >= 0.05)) return true;
		}
		return false;
	};
	/**
	 * What a stroke drawn while reviewing is on, as the recording names it: the recorded element it's on or in (a
	 * stroke on a link in the drawer is on the drawer), or the canvas filmed or a three.js scene's; else as the kit
	 * named it. Of those it's in, the nearest that moved at this moment (the drawer sliding, not the card in it that
	 * changed colour earlier), else the nearest.
	 */
	const recordedSelector = (found) => {
		const target = found?.targets?.[0];
		const node = found?.anchor instanceof Element ? found.anchor : safeQuery(target?.selector);
		if (!node) return target?.selector ?? null;
		// What the recording names, by its element on the page: its selector, and whether it moved round now.
		const named = new Map();
		const add = (element, selector, moving) => {
			if (!element || !selector) return;
			const known = named.get(element);
			named.set(element, { selector: known?.selector ?? selector, moving: Boolean(known?.moving || moving) });
		};
		// The page's endless background loops move all the time: they aren't what moved at this moment.
		const playing = (animation) => !isBackgroundLoop(animation, settled) && runsOf(animation).some((run) => near(beginsAt(run), run.end ?? duration, t));
		const animated = new Set(trace.animations.filter(playing).map(laneKey));
		for (const [elementId, element] of elements) add(elementOn(elementId), element.selector, animated.has(elementId) || movedNear(element, t));
		trace.animations.forEach((animation, index) => {
			if (!animation.element && animation.target) add(playedOn(index), animation.target.selector, animated.has(laneKey(animation)));
		});
		for (const film of filmed) add(film.element, film.selector, near(film.startAt, film.endAt, t));
		for (const item of [...threeClips, ...threeObjects]) {
			const from = item.from ?? item.samples?.[0]?.[0] ?? 0;
			add(item.canvas ? safeQuery(item.canvas) : null, item.canvas, near(from, item.to ?? item.samples?.at(-1)?.[0] ?? from, t));
		}
		let nearest = null;
		for (let up = node; up instanceof Element; up = up.parentElement ?? up.getRootNode?.().host) {
			const one = named.get(up);
			if (!one) continue;
			if (one.moving) return one.selector;
			nearest ??= one.selector;
		}
		return nearest ?? target?.selector ?? null;
	};
	// Strokes on the page while this is open: marks at this moment of the recording, on what the recording names.
	kit.setMoment((found) => {
		const selector = recordedSelector(found);
		return { recording: { id, at: Math.round(t), ...(selector ? { selector } : {}) }, words: sec(t) };
	});
	taken.push(() => kit.setMoment(null));

	// --- Keys: play and pause, a frame at a time, and the ends --------------------------------------------------------

	/** A frame of the recording: as often as the page drew while it was recorded (most draw 60 times a second). */
	const frameMs = (() => {
		const gaps = [];
		for (const element of trace.elements) {
			const samples = element.samples ?? [];
			for (let index = 1; index < samples.length && gaps.length < 4000; index += 1) gaps.push(samples[index][0] - samples[index - 1][0]);
		}
		gaps.sort((a, b) => a - b);
		const typical = gaps[Math.floor(gaps.length / 2)];
		return typical > 0 ? clamp(typical, 1000 / 240, 1000 / 24) : 1000 / 60;
	})();
	const stepBy = (ms) => {
		pause();
		seek(t + ms);
	};
	const jumpTo = (at) => {
		pause();
		seek(at);
	};
	/** What each key does: Space or K plays and pauses; ← → (and , .) a frame, with ⇧ 100 ms; Home and End the ends. */
	const TRANSPORT = new Map([
		[" ", () => play()],
		["k", () => play()],
		["ArrowLeft", (event) => stepBy(event.shiftKey ? -100 : -frameMs)],
		["ArrowRight", (event) => stepBy(event.shiftKey ? 100 : frameMs)],
		[",", () => stepBy(-frameMs)],
		[".", () => stepBy(frameMs)],
		["Home", () => jumpTo(0)],
		["End", () => jumpTo(duration)],
	]);
	/** Keys the comment box gives way to while it's empty, where they'd do nothing. */
	const PASSING = [" ", "ArrowLeft", "ArrowRight", "Home", "End"];
	/** Whether a key goes to what the person is typing in: a field, or text being edited, but not the empty comment box. */
	const typing = (event) =>
		event.composedPath().some((node) => {
			if (!(node instanceof HTMLElement) || !node.isConnected) return false;
			if (node === input) return Boolean(input.value) || !PASSING.includes(event.key);
			return node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName);
		});
	let spaceTaken = false;
	const onKey = (event) => {
		const key = event.key?.length === 1 ? event.key.toLowerCase() : event.key;
		const act = TRANSPORT.get(key);
		if (!act || event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
		// A page that needs its keys (a game, a 3D scene) keeps these too, as it keeps the kit's:
		// window.contextpen = { keys: false }.
		if ((kit.canvasHook ? kit.canvasHook() : window.contextpen)?.keys === false) return;
		const path = event.composedPath();
		const target = path[0];
		// The easing card has keys of its own (its handles move with the arrows), and so do the kit's other controls.
		if (typing(event) || (editor && path.includes(editor.element))) return;
		if (target instanceof Element && kit.isOurs?.(target) && !panel.contains(target)) return;
		// A clip or a pin is chosen with Space, as a button is pressed.
		if (key === " " && target instanceof Element && panel.contains(target) && target.closest(".clip, .pin")) return;
		// The page under the review doesn't also act on it (Space would scroll it, an arrow move its carousel). Nor is
		// the key the person's hand on the page: what moves it next is the recording shown at another moment.
		event.preventDefault();
		event.stopPropagation();
		handAt = -Infinity;
		if (key === " ") spaceTaken = true;
		if ((key === " " || key === "k") && event.repeat) return;
		act(event);
	};
	/** Space let go, after it played or paused: the button with the focus isn't pressed by it as well. */
	const onKeyUp = (event) => {
		if (event.key !== " " || !spaceTaken) return;
		spaceTaken = false;
		event.preventDefault();
		event.stopPropagation();
	};
	addEventListener("keydown", onKey, true);
	addEventListener("keyup", onKeyUp, true);
	taken.push(() => {
		removeEventListener("keydown", onKey, true);
		removeEventListener("keyup", onKeyUp, true);
	});
	/** Whether the person is typing somewhere now (in the page, or in the kit), so the review doesn't take the focus. */
	const typingNow = () => {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
		return active instanceof HTMLElement && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
	};

	/**
	 * Esc, as the kit hands it on: what's chosen goes first (the easing card with it), and true says it went; false,
	 * with nothing chosen, leaves the review to close.
	 */
	const dismiss = () => {
		if (!chosen && !editor) return false;
		choose(null);
		closeEditor();
		return true;
	};

	/** Everything the review took, given back, and the panel gone. */
	const shut = () => {
		pause();
		closeEditor();
		removeEventListener("keydown", onKey, true);
		removeEventListener("keyup", onKeyUp, true);
		rulerSize?.disconnect();
		trial?.cancel();
		stopReplay();
		cancelOwnFrame(following);
		const three = window.__contextpenEarly?.three?.renderers ?? [];
		for (const film of filmed) {
			film.video?.pause();
			film.overlay?.remove();
			film.tag?.remove();
			if (film.opacity && film.element) {
				film.element.style.setProperty("opacity", film.opacity.value, film.opacity.priority);
				kit.cover?.(film.element, false);
			}
			// A three.js renderer whose canvas was painted into reads its state afresh next time.
			if (film.paint) three.find((renderer) => renderer.domElement === film.element)?.resetState?.();
			if (film.own && film.url) URL.revokeObjectURL(film.url);
		}
		for (const [name, handler] of handInputs) removeEventListener(name, handler, { capture: true });
		removeEventListener("scroll", onScroll);
		headSize?.disconnect();
		if (scrolls.length) window.scrollTo({ left: scrolledFrom.x, top: scrolledFrom.y, behavior: "instant" });
		letGo();
		// A canvas painted into is the page's again: one that draws only when something changes is asked to.
		if (filmed.some((film) => film.paint)) dispatchEvent(new Event("resize"));
		clearInterval(pinTimer);
		kit.setMoment(null);
		panel.remove();
	};
	const close = () => {
		shut();
		onClose?.();
	};
	// From here the review shows itself (its replay, its films, the frames it asks for): failing now, it shuts as it
	// would have closed, and what was taken before gives back whatever that didn't reach.
	taken.push(shut);

	choose(null);
	seek(0);
	fitHeader();
	drawPins();
	for (const film of filmed) showFilm(film);
	if (filmed.length) follow();
	// Its keys answer at once: the focus goes to Play (not left on the dock's Record, which Space would open again),
	// unless the person is typing somewhere.
	if (!typingNow()) $(".play").focus({ preventScroll: true });
	return { close, seek, dismiss, element: panel, stripFor };
};
