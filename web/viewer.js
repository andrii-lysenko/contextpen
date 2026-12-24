/**
 * The media viewer: a video, a sound or a picture with a timeline under it, marked up with the same kit as a
 * page. A stroke on the picture becomes a region of the frame at a moment ("circled the top right of the frame
 * at 0:21.40"), with the frame and the stroke saved for when Claude needs to look; a drag along the timeline
 * becomes a stretch of time, with how loud it is. Claude draws back on both: a bracket over a stretch, ink
 * round part of a frame after seeking to it. A picture has no time: a stroke on it, and Claude's ink, mark the picture
 * or part of it ("boxed the left of the picture").
 *
 * Beside the picture, the marks in time order, each with its frame, its note, where it stands and Claude's
 * answer; numbered pins on the timeline. Compare plays another cut in step: side by side, or wiped over this one.
 *
 * The timeline starts as one compact track. Expanded, it's taller, shows an edit's tracks as lanes, and zooms.
 * Dragging along it selects a stretch, with edges to adjust that snap to cuts and marks; clicking a clip selects
 * the clip. Either way a comment box opens on the selection, and the comment becomes the mark.
 */
import { classifyStroke, formatTime, isFlat, markVerb, regionWords, strokeBox } from "./engine.js";
import { kit } from "./kit.js";
import { ORBIT_CSS, orbitSvg } from "./orbit.js";
import { createShader, filmstripOf } from "./shader.js";

const board = new URLSearchParams(location.search).get("board");
const media = await fetch(`/api/media/${board}`).then((response) => response.json());
const info = media.info ?? {};
/** The edit's tracks, when the board was opened from one: shots, narration, music, overlays. */
const timeline = media.hasTimeline ? await fetch(`/api/media/${board}/timeline`).then((response) => (response.ok ? response.json() : null)).catch(() => null) : null;
const isImage = media.mediaType.startsWith("image");
/** A fragment shader, played like a video: its time on the timeline, its uniforms as controls beside it. */
const isShader = media.mediaType === "text/x-glsl";
/** An earlier version of a shader, when the address asks for one (the versions bar's ‹). */
const shownVersion = new URLSearchParams(location.search).get("v");
const isAudio = media.mediaType.startsWith("audio") || (!info.video && !isImage && info.audio);

const $ = (selector) => document.querySelector(selector);
const stage = $(".stage");
const frame = $(".frame");
const track = $(".track");
const playhead = $(".playhead");
const selection = $(".selection");
const hoverTime = $(".hovertime");
const bands = $(".bands");
const paint = $(".paint");
const cuts = $(".cuts");
const pins = $(".pins");
const timelineEl = $(".timeline");
const scroller = $(".scroller");
const sheet = $(".sheet");
const gutter = $(".gutter");
const snapline = $(".snapline");
const cards = $(".cards");
const nowPanel = $(".now");
/** A frame's length, for stepping one at a time: the media's own rate, else 30 a second. */
const FRAME = 1 / (info.fps || 30);
/** How many times the timeline's width the whole length takes: 1 fits it all. */
let zoom = 1;
let expanded = false;
/** What's selected on the timeline to comment on: a stretch, or clips of the edit (with the stretch they span). */
let chosen = null;
/** Why the file can't be shown, once something has gone wrong: it's gone from where it was, or unreadable here. */
let loadProblem = null;
/** Compare plays another cut in step with this one: only a video's, and only while this one's file is there. */
const canCompare = Boolean(info.video) && !isImage && !isShader && !isAudio && !media.missing;

document.title = `${media.title} · ContextPen`;
// The mark in the header draws itself once as the viewer opens.
document.head.append(Object.assign(document.createElement("style"), { textContent: ORBIT_CSS }));
const brandMark = document.querySelector(".brand .mark");
if (brandMark) brandMark.innerHTML = orbitSvg({ size: 18, state: "intro" });
$(".file").textContent = media.title;

/** @type {HTMLVideoElement | HTMLImageElement} */
const picture = isShader ? createShader(info) : document.createElement(isImage ? "img" : "video");
// A file that's gone isn't asked for: the stage says what became of it instead (see "A file that can't be shown").
if (!media.missing) {
	if (isShader) picture.load(`/media/${board}${shownVersion ? `?v=${shownVersion}` : ""}`);
	else picture.src = `/media/${board}`;
}
if (!isImage && !isShader) {
	picture.preload = "auto";
	picture.playsInline = true;
	if (isAudio) picture.poster = "";
}
// Its own id, so ink drawn on it keeps to it when a compared cut's frame comes before it on the stage.
picture.id = "picture";
frame.append(picture);
if (isAudio) {
	// Sound has no picture: its name stands in the stage, and the waveform below is the thing to mark.
	picture.hidden = true;
	const card = document.createElement("div");
	card.className = "sound";
	card.textContent = media.title;
	frame.append(card);
}

const duration = () => (isImage ? 0 : Number.isFinite(picture.duration) && picture.duration > 0 ? picture.duration : info.duration || 0);
const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
const percent = (value) => `${Math.round(value * 100)}%`;
/**
 * Whether a board's file is gone from where it was: the hub has nothing to serve for it. A browser fails a missing
 * source the way it fails one it can't read, so a byte of it is asked for to tell the two apart.
 */
const isGone = (id) =>
	fetch(`/media/${id}`, { headers: { range: "bytes=0-0" }, cache: "no-store" })
		.then((response) => response.status === 404)
		.catch(() => false);

$(".meta").textContent = [
	info.width && info.height ? `${info.width}×${info.height}` : null,
	info.duration ? `${info.duration.toFixed(2)} s` : null,
	isAudio ? "audio" : isShader ? "shader" : null,
]
	.filter(Boolean)
	.join(" · ");

if (isImage) {
	for (const element of [".controls", ".timeline"]) $(element).style.display = "none";
}
$(".compare-wrap").hidden = !canCompare;
// What to do here, in the hint and the empty list, by what it is: a picture has no timeline, a sound no picture.
const howTo = isImage
	? "Draw on the picture (P), or box or point at part of it: your marks list here, with what came of them."
	: isAudio
		? "Drag along the timeline to comment on a stretch of the sound: your marks list here in time order, with what came of them."
		: "Draw on the picture, or drag along the timeline: your marks list here in time order, with what came of them.";
$(".empty-list").textContent = howTo;
if (isAudio) $(".hint").innerHTML = "Drag along the timeline to comment on a stretch · <kbd>I</kbd> <kbd>O</kbd> in and out · <kbd>[</kbd> <kbd>]</kbd> marks · <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd>";
// No sound, no sound button.
if (!info.audio) $(".sound-toggle").hidden = true;
// A picture is all stage: it leaves room at the bottom for the dock.
if (isImage) stage.classList.add("still");

// --- The timeline -------------------------------------------------------------------------------------------------

let peaks = [];

const trackRect = () => track.getBoundingClientRect();
const timeAtX = (clientX) => {
	const rect = trackRect();
	return clamp((clientX - rect.left) / rect.width, 0, 1) * duration();
};
const xAtTime = (seconds) => {
	const rect = trackRect();
	return rect.left + (seconds / Math.max(duration(), 0.001)) * rect.width;
};

/** How loud a stretch is against the loudest moment of the whole: what an ear would notice first. */
const soundOf = (from, to) => {
	if (!peaks.length || !duration()) return "";
	const first = Math.floor((from / duration()) * peaks.length);
	const last = Math.max(first + 1, Math.ceil((to / duration()) * peaks.length));
	const slice = peaks.slice(first, last);
	if (!slice.length) return "";
	const average = slice.reduce((sum, value) => sum + value, 0) / slice.length;
	const loudest = Math.max(...slice);
	return `; sound averages ${percent(average)} and peaks at ${percent(loudest)} of the loudest moment`;
};

const stretchWords = (from, to) => ({
	human: `${formatTime(from)}–${formatTime(to)}`,
	context: `${formatTime(from)}–${formatTime(to)} (${(to - from).toFixed(2)} s${soundOf(from, to)})`,
});

// --- The edit: its tracks as lanes, and what a mark covers in it ------------------------------------------------

const ROLES = { video: "shot", speech: "line", audio: "sound", graphics: "overlay", captions: "caption", markers: "marker" };
const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const baseName = (path) => String(path).split("/").pop();

/** An item as a mark names it: "s09 v-kitchen9", or a narrator line by its words. */
const itemWords = (item, { at } = {}) => {
	const name = `${item.id}${item.label && item.label !== item.id ? ` ${item.label}` : ""}`;
	const said = item.text ? ` "${short(item.text, 90)}"` : "";
	const source =
		at !== undefined && item.source
			? ` (${baseName(item.source)} at ${((item.in ?? 0) + (at - item.start) * (item.speed ?? 1)).toFixed(2)} s)`
			: ` (${formatTime(item.start)}–${formatTime(item.end)})`;
	return `${name}${said}${source}`;
};

/** What a moment or a stretch covers in the edit, track by track: what Claude needs to change the right thing. */
const coversOf = (from, to = from) => {
	if (!timeline) return undefined;
	const parts = [];
	for (const track of timeline.tracks) {
		const hit = track.items.filter((item) => (from === to ? item.start <= from && item.end > from : item.start < to && item.end > from));
		if (hit.length === 0) continue;
		const named = hit.slice(0, 4).map((item) => itemWords(item, from === to ? { at: from } : {}));
		parts.push(`${track.label.toLowerCase()} ${named.join(", ")}${hit.length > 4 ? ` and ${hit.length - 4} more` : ""}`);
	}
	return parts.length ? parts.join("; ") : undefined;
};

const lanes = $(".lanes");
const clipsByItem = new Map();

const drawLanes = () => {
	if (!timeline || !duration()) return;
	lanes.replaceChildren();
	timelineEl.classList.add("edit");
	gutter.replaceChildren(...timeline.tracks.map((one) => Object.assign(document.createElement("span"), { textContent: one.label, title: one.label })));
	clipsByItem.clear();
	const total = duration();
	// The cuts between shots, on the compact track too.
	const shots = timeline.tracks.find((one) => one.kind === "video");
	cuts.replaceChildren(
		...(shots?.items ?? [])
			.filter((item) => item.start > 0.05 && item.start < total - 0.05)
			.map((item) => {
				const cut = document.createElement("span");
				cut.style.left = `${(item.start / total) * 100}%`;
				return cut;
			})
	);
	for (const track of timeline.tracks) {
		const lane = document.createElement("div");
		lane.className = "lane";
		for (const item of track.items) {
			const clip = document.createElement("div");
			clip.className = `clip ${track.kind}`;
			clip.style.left = `${(Math.min(item.start, total) / total) * 100}%`;
			clip.style.width = `${(Math.max(Math.min(item.end, total) - item.start, 0.05) / total) * 100}%`;
			clip.textContent = track.kind === "speech" && item.text ? item.text : `${item.id}${item.label && item.label !== item.id ? ` · ${item.label}` : ""}`;
			clip.dataset.item = item.id;
			clip.setAttribute("data-ink-role", ROLES[track.kind] ?? "item");
			clip.setAttribute("data-ink-name", `${item.id}${item.label && item.label !== item.id ? ` · ${item.label}` : ""}${item.text ? ` "${short(item.text, 60)}"` : ""}`);
			clip.title = [`${track.label} ${item.id}`, `${formatTime(item.start)}–${formatTime(item.end)}`, item.label, item.text && `"${item.text}"`, item.detail && short(item.detail, 300)]
				.filter(Boolean)
				.join("\n");
			pressable(clip, clip.title.split("\n").slice(0, 2).join(", "), (event) => clip.dispatchEvent(new MouseEvent("click", { shiftKey: event.shiftKey, metaKey: event.metaKey })));
			clip.addEventListener("click", (event) => {
				if (isDrawingTool()) return;
				// A click picks the clip to comment on; Shift or ⌘ adds it to the clips picked already.
				const adding = (event.shiftKey || event.metaKey) && chosen?.items.length;
				const items = adding ? (chosen.items.includes(item.id) ? chosen.items.filter((id) => id !== item.id) : [...chosen.items, item.id]) : [item.id];
				if (!items.length) return clearSelection();
				chooseItems(items);
				if (!adding) seekTo(item.start + 0.01);
			});
			lane.append(clip);
			clipsByItem.set(item.id, { clip, item, track });
		}
		lanes.append(lane);
	}
	nowShown = "";
	marksDrawn = "";
};

let nowShown = "";
/** The heading over what's under the playhead, which says when that is. */
let nowHeading = null;
/** The clips under the playhead, outlined, and the time over them, kept up on every frame. */
const markNow = () => {
	if (!timeline) return;
	const t = picture.currentTime;
	// The time changes every frame, the clips under it only now and then: the rows are built again only for those.
	const heading = `At ${formatTime(t)}`;
	if (nowHeading && nowHeading.textContent !== heading) nowHeading.textContent = heading;
	const now = [];
	for (const { item } of clipsByItem.values()) if (item.start <= t && item.end > t) now.push(item.id);
	const key = now.join(",");
	if (key === nowShown) return;
	nowShown = key;
	for (const { clip, item } of clipsByItem.values()) clip.classList.toggle("now", now.includes(item.id));
	showNow(t);
};

/** Beside the picture, for an edit: each track's item under the playhead, as a mark there would name it. */
const showNow = (t) => {
	if (!timeline) return;
	nowPanel.hidden = false;
	nowHeading = Object.assign(document.createElement("h2"), { textContent: `At ${formatTime(t)}` });
	const rows = [nowHeading];
	for (const lane of timeline.tracks) {
		const item = lane.items.find((one) => one.start <= t && one.end > t);
		const row = document.createElement("div");
		row.className = "row";
		const name = document.createElement("span");
		name.textContent = lane.label;
		const what = document.createElement("div");
		what.textContent = item ? (item.text ? `“${item.text}”` : `${item.id}${item.label && item.label !== item.id ? ` · ${item.label}` : ""}`) : "—";
		if (item) {
			// Where in its source the playhead is, worked out when someone points at it rather than on every frame.
			const describe = () => (what.title = itemWords(item, { at: picture.currentTime }));
			describe();
			what.addEventListener("mouseenter", describe);
		}
		row.append(name, what);
		rows.push(row);
	}
	nowPanel.replaceChildren(...rows);
};

/** How Claude draws on a picture, which has no time: said in its outline, and when Claude names a stretch of one. */
const PICTURE_DRAW = "Draw on all of it with the target picture, or on part of it with picture --region x,y,w,h (each from 0 to 1).";

/** A picture's size, as the hub or the browser knows it ("1200×800"), or nothing before either does. */
const sizeOf = () => {
	const width = info.width || picture.naturalWidth;
	const height = info.height || picture.naturalHeight;
	return width && height ? `${width}×${height}` : "";
};

/**
 * The media for Claude and how to draw on it: a picture by its size, as it has no time; else its length and where the
 * playhead is, with an edit's tracks and the ids of their items it can draw on (item:s09).
 */
const outlineText = () => {
	const size = isImage ? sizeOf() : "";
	const lines = [
		isImage
			? `Picture: ${media.title}${size ? ` (${size})` : ""}.`
			: `Media: ${media.title} (${formatTime(duration())}), playhead at ${formatTime(picture.currentTime)}${picture.paused ? ", paused" : ", playing"}.`,
	];
	// A file that doesn't load, and why: what the person sees on the stage instead of the picture.
	if (loadProblem) lines.push(`It can't be shown: ${loadProblem}`);
	// The cut compared with this one, and where it shows: marks on it name it.
	if (other) lines.push(`Compared with "${other.dataset.title}" (${mode === "wipe" ? "wiped over this cut, left of the handle" : "side by side, on the left"}), playing in step.`);
	if (isImage) lines.push(PICTURE_DRAW);
	else if (timeline) {
		for (const track of timeline.tracks) {
			lines.push(`${track.label} (${track.kind}):`);
			for (const item of track.items.slice(0, 120)) {
				lines.push(
					`- [item:${item.id}] ${formatTime(item.start)}–${formatTime(item.end)}${item.label ? ` ${item.label}` : ""}${item.text ? ` "${short(item.text, 140)}"` : ""}${item.source ? ` · ${item.source}${item.in ? ` from ${item.in} s` : ""}` : ""}`
				);
			}
			if (track.items.length > 120) lines.push(`- and ${track.items.length - 120} more`);
		}
	} else {
		lines.push("No edit: draw on a moment (@21.4 with --region x,y,w,h) or a stretch (@18.6-25.1).");
	}
	if (isShader) lines.push(...shaderOutline());
	const marks = [...kit.state.marks.values()].map(({ mark }) => `#${mark.n} (${mark.author === "claude" ? "Claude's" : "theirs"}) ${mark.context ?? mark.reading}`);
	if (marks.length) lines.push("Marks:", ...marks.map((line) => `- ${line}`));
	return lines.join("\n");
};

kit.onCommand("outline", async () => ({ ok: true, text: outlineText() }));

/** How many decimals the ruler's times need for ticks this far apart: two at 0.25 s, one at 0.1 or 0.5 s, none from 1 s. */
const rulerDecimals = (step) => (step >= 1 ? 0 : Math.abs(step * 10 - Math.round(step * 10)) < 1e-6 ? 1 : 2);

/** A tick's time on the ruler, to the decimals its step needs: rounded to them first, so no tick reads 0:60. */
const rulerTime = (seconds, decimals) => {
	const scale = 10 ** decimals;
	const units = Math.round(seconds * scale);
	const whole = Math.floor(units / scale);
	const time = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
	return decimals ? `${time}.${String(units % scale).padStart(decimals, "0")}` : time;
};

const drawRuler = () => {
	const ruler = $(".ruler");
	ruler.innerHTML = "";
	const total = duration();
	if (!total) return;
	const width = trackRect().width;
	const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find((one) => (one / total) * width >= 64) ?? total / 10;
	const decimals = rulerDecimals(step);
	const ticks = [];
	for (let index = 0; index * step <= total + 0.001 && index < 4000; index += 1) {
		const seconds = index * step;
		const tick = document.createElement("span");
		tick.style.left = `${(seconds / total) * 100}%`;
		tick.textContent = rulerTime(seconds, decimals);
		// The first and the last sit inside the ends, rather than half past them.
		if (index === 0) tick.classList.add("first");
		else if (total - seconds < step * 0.5) tick.classList.add("last");
		ticks.push(tick);
	}
	ruler.replaceChildren(...ticks);
};

/** The filmstrip: 36 frames across the whole length, side by side in one picture. A shader's is drawn here. */
const STRIP_FRAMES = 36;
let filmstrip = null;
let stripUrl = isShader || media.missing ? null : `/api/media/${board}/strip`;

/** Where the track shows on the screen: the part of it inside the timeline's window, when it's zoomed in. */
const visibleTrack = () => {
	const rect = trackRect();
	const box = scroller.getBoundingClientRect();
	const left = Math.max(rect.left, box.left);
	const right = Math.min(rect.right, box.right);
	return { rect, left, right, width: Math.max(0, right - left) };
};

/** The times at the window's edges: everything, unless the timeline is zoomed in. */
const visibleTimes = () => {
	const total = duration();
	const { rect, left, right } = visibleTrack();
	if (!rect.width) return { from: 0, to: total };
	return { from: ((left - rect.left) / rect.width) * total, to: ((right - rect.left) / rect.width) * total };
};

/** The canvas's size, measured on resize and zoom rather than every frame: reading it while playing forced a layout. */
let paintBox = { width: 0, height: 0, ratio: 1 };
const measurePaint = () => {
	const { width } = visibleTrack();
	paintBox = { width, height: track.clientHeight, ratio: devicePixelRatio || 1 };
	paint.width = Math.round(paintBox.width * paintBox.ratio);
	paint.height = Math.round(paintBox.height * paintBox.ratio);
	paint.style.width = `${paintBox.width}px`;
	paint.style.height = `${paintBox.height}px`;
};

/**
 * The track as it looks now: frames along the top, each the shape of the picture and showing its moment, and the
 * waveform below, brighter where it's been played. Only the part on the screen is drawn.
 */
const drawPaint = () => {
	if (!paintBox.width) measurePaint();
	const { width, height, ratio } = paintBox;
	const context = paint.getContext("2d");
	context.setTransform(ratio, 0, 0, ratio, 0, 0);
	context.clearRect(0, 0, width, height);
	const total = duration();
	if (!total || !width) return;
	const { rect, left } = visibleTrack();
	paint.style.left = `${left - rect.left}px`;
	const offset = left - rect.left;
	const timeAt = (x) => ((offset + x) / rect.width) * total;
	const stripHeight = info.video ? Math.round(height * (info.audio ? 0.56 : 1)) : 0;
	const sheetWidth = filmstrip?.naturalWidth || filmstrip?.width || 0;
	const sheetHeight = filmstrip?.naturalHeight || filmstrip?.height || 0;
	if (sheetWidth && stripHeight) {
		const sourceWidth = sheetWidth / STRIP_FRAMES;
		const tile = Math.max(14, stripHeight * (sourceWidth / sheetHeight));
		// Tiles sit on a grid of the whole timeline, so they don't swim as it scrolls.
		for (let index = Math.floor(offset / tile); index * tile < offset + width; index += 1) {
			const x = index * tile - offset;
			const frameIndex = clamp(Math.floor((timeAt(x + tile / 2) / total) * STRIP_FRAMES), 0, STRIP_FRAMES - 1);
			context.drawImage(filmstrip, frameIndex * sourceWidth, 0, sourceWidth, sheetHeight, x, 0, tile, stripHeight);
		}
	}
	if (!peaks.length) return;
	const top = stripHeight;
	const room = height - stripHeight;
	const played = ((isImage ? 0 : picture.currentTime) / total) * rect.width - offset;
	const peakAt = (t) => {
		// Between two peaks, a blend of both: a zoomed-in waveform rises and falls rather than stepping.
		const position = clamp((t / total) * peaks.length - 0.5, 0, peaks.length - 1);
		const low = Math.floor(position);
		const high = Math.min(peaks.length - 1, low + 1);
		return peaks[low] + (peaks[high] - peaks[low]) * (position - low);
	};
	// Two fills, played and still to play, rather than a colour change per bar.
	for (const [color, isPlayed] of [
		["#ccccd1", true],
		["#6b6b70", false],
	]) {
		context.fillStyle = color;
		context.beginPath();
		for (let x = 0; x < width; x += 3) {
			if (x < played !== isPlayed) continue;
			const bar = Math.max(1.5, peakAt(timeAt(x)) * (room - 8));
			context.rect(x, top + (room - bar) / 2, 1.8, bar);
		}
		context.fill();
	}
};

/**
 * The control the keyboard last moved to, rather than the mouse. Space presses it, as it does anywhere; a control
 * clicked with the mouse keeps the focus too, but Space then still plays and pauses, as in an editor. It's noted as
 * the focus arrives: once a key is down, the browser counts whatever has the focus as reached by the keyboard.
 */
let keyboardFocus = null;
addEventListener(
	"focusin",
	(event) => {
		const target = event.composedPath()[0];
		keyboardFocus = target instanceof Element && target.matches(":focus-visible") ? target : null;
	},
	true
);

/** Space on a button or menu item the keyboard reached (the play button aside, which plays either way). */
const pressesControl = (event) => {
	if (event.key !== " ") return false;
	const target = event.composedPath()[0];
	return target === keyboardFocus && target.matches('button, [role="button"], [role^="menuitem"]') && !target.matches(".play");
};

/** Something clicked that the keyboard reaches too: Tab to it, Enter or Space to press it. */
const pressable = (element, label, run) => {
	element.tabIndex = 0;
	element.setAttribute("role", "button");
	if (label) element.setAttribute("aria-label", label);
	element.addEventListener("keydown", (event) => {
		if (event.target !== element || (event.key !== "Enter" && event.key !== " ")) return;
		// Clicked with the mouse, it leaves Space to play and pause.
		if (event.key === " " && !pressesControl(event)) return;
		event.preventDefault();
		event.stopPropagation();
		run(event);
	});
};

/**
 * When a mark is, for its order and its pin: its moment, or the start of its stretch. A picture has no time, whatever
 * a mark Claude drew on it at @0 before kept: its marks go in the order they were made.
 */
const timeOf = (mark) => (isImage ? undefined : (mark.time?.at ?? mark.time?.from));
const isResolved = (mark) => mark.status === "resolved";
const whenOf = (mark) =>
	isImage
		? "On the picture"
		: mark.time?.at !== undefined
			? formatTime(mark.time.at)
			: mark.time?.from !== undefined
				? `${formatTime(mark.time.from)}–${formatTime(mark.time.to)}`
				: "";
/** Whether a mark is at the playhead: its moment near it, or its stretch around it. */
const covering = (mark, t) =>
	mark.time?.at !== undefined ? Math.abs(t - mark.time.at) < 0.3 : mark.time?.from !== undefined && t >= mark.time.from && t <= mark.time.to;

let filter = "all";

/** A mark's picture in the list: the frame it was drawn on, with the stroke; else the filmstrip at its moment. */
const thumbOf = (mark) => {
	if (isAudio) return null;
	const aspect = info.width && info.height ? info.width / info.height : 16 / 9;
	const height = aspect >= 1 ? 44 : 60;
	const width = Math.round(Math.min(96, Math.max(32, height * aspect)));
	if (mark.frame) {
		const image = document.createElement("img");
		image.className = "thumb";
		image.src = `/frames/${mark.id}.jpg`;
		image.alt = "";
		image.loading = "lazy";
		Object.assign(image.style, { width: `${width}px`, height: `${height}px` });
		return image;
	}
	// The filmstrip is this cut's: a mark on the compared cut has no picture from it.
	if (cutOf(mark)) return null;
	const at = timeOf(mark);
	if (at === undefined || !info.video || !duration() || !stripUrl) return null;
	// The filmstrip is 36 frames side by side.
	const index = Math.min(35, Math.max(0, Math.floor((at / duration()) * 36)));
	const box = document.createElement("span");
	box.className = "thumb";
	Object.assign(box.style, {
		width: `${width}px`,
		height: `${height}px`,
		backgroundImage: `url(${stripUrl})`,
		backgroundSize: `${width * 36}px ${height}px`,
		backgroundPosition: `-${index * width}px 0`,
	});
	return box;
};

/** A mark in the list: its picture, when it is, what was said, and where it stands. */
const cardFor = (mark) => {
	const card = document.createElement("div");
	card.className = `card ${mark.author}${isResolved(mark) ? " resolved" : ""}`;
	card.dataset.id = mark.id;
	const thumb = thumbOf(mark);
	const body = document.createElement("div");
	const head = document.createElement("div");
	head.className = "head";
	const num = document.createElement("span");
	num.className = `num ${mark.author}${isResolved(mark) ? " resolved" : ""}`;
	num.textContent = isResolved(mark) ? "✓" : String(mark.n);
	head.append(num, `${mark.author === "claude" ? "Claude · " : ""}${whenOf(mark)}`);
	const acts = document.createElement("span");
	acts.className = "acts";
	if (mark.author === "person" && mark.kind !== "text") {
		const edit = Object.assign(document.createElement("button"), { type: "button", textContent: "Edit", title: "Change the comment" });
		edit.addEventListener("click", async () => {
			await kit.reveal(mark.id);
			kit.editNote(mark.id);
		});
		acts.append(edit);
	}
	const erase = Object.assign(document.createElement("button"), { type: "button", textContent: "Delete", title: "Erase this mark (⌘Z puts it back)" });
	erase.addEventListener("click", () => kit.removeMark(mark.id));
	acts.append(erase);
	head.append(acts);
	body.append(head);
	const words = mark.kind === "text" ? mark.note : mark.note || mark.ink?.label || "";
	if (words) body.append(Object.assign(document.createElement("p"), { className: "note", textContent: words }));
	if (mark.kind !== "text") body.append(Object.assign(document.createElement("p"), { className: words ? "reading" : "note", textContent: mark.reading }));
	if (mark.author === "person") {
		const status = document.createElement("div");
		if (isResolved(mark)) {
			status.className = "status ok";
			status.textContent = `✓ Resolved${mark.answer ? ` · Claude: ${mark.answer}` : ""}`;
		} else if (mark.status === "sent") {
			status.className = "status";
			status.textContent = "Sent to Claude";
		} else {
			status.className = "status wait";
			status.textContent = "Waiting · goes with your next message";
			const send = Object.assign(document.createElement("button"), { type: "button", textContent: "Send", title: "Send this mark to Claude now" });
			send.addEventListener("click", () => kit.send([mark.id]));
			status.append(send);
		}
		body.append(status);
	}
	card.addEventListener("click", (event) => {
		if (!event.target.closest("button")) kit.reveal(mark.id);
	});
	pressable(card, `Mark ${mark.n}: ${mark.note || mark.reading}`, () => kit.reveal(mark.id));
	if (thumb) card.append(thumb);
	else card.style.gridTemplateColumns = "minmax(0, 1fr)";
	card.append(body);
	return card;
};

/** What a mark says on the timeline: the comment, Claude's label, or what Claude answered. */
const labelOf = (mark) => {
	const said = mark.author === "claude" ? mark.ink?.label || mark.note : mark.note;
	if (isResolved(mark)) return `✓ ${mark.answer || said || "Resolved"}`;
	return said || "";
};

/**
 * A stretch marked on the timeline, as an editor shows a region: tinted, a bar along its top, the comment on it.
 * Clicking the comment opens the mark's menu (Send, Note, Erase).
 */
const regionFor = (mark, kind, total) => {
	const region = document.createElement("div");
	region.className = `band ${kind}`;
	region.dataset.id = mark.id;
	Object.assign(region.style, { left: `${(mark.time.from / total) * 100}%`, width: `${((mark.time.to - mark.time.from) / total) * 100}%` });
	const words = labelOf(mark);
	const wide = ((mark.time.to - mark.time.from) / total) * sheet.clientWidth >= 44;
	if (words && wide) {
		const label = document.createElement("button");
		label.type = "button";
		label.className = "label";
		label.textContent = words;
		label.title = `#${mark.n} · ${mark.reading} — ${words}`;
		label.addEventListener("pointerdown", (event) => event.stopPropagation());
		label.addEventListener("click", (event) => {
			event.stopPropagation();
			kit.menu(mark.id);
		});
		region.append(label);
	}
	return region;
};

/** A mark gone to from its card or its pin: its region and its pin light up for a moment. */
const flash = (id) => {
	for (const element of [bands.querySelector(`[data-id="${id}"]`), ...pins.querySelectorAll(`[data-ids~="${id}"]`)]) {
		element?.animate([{ filter: "brightness(1)" }, { filter: "brightness(1.9)" }, { filter: "brightness(1)" }], { duration: 900, easing: "ease-in-out" });
	}
};

/**
 * The numbered pins above the track. Marks too close to tell apart share one pin ("4·5"), and clicking it
 * shows each of them in turn.
 */
const drawPins = (all, total) => {
	const room = pins.clientWidth || 1;
	const placed = all
		.filter((mark) => timeOf(mark) !== undefined)
		.sort((a, b) => timeOf(a) - timeOf(b) || a.n - b.n);
	const groups = [];
	for (const mark of placed) {
		const x = (timeOf(mark) / total) * room;
		const last = groups.at(-1);
		if (last && x - last.x < 18) last.marks.push(mark);
		else groups.push({ x, marks: [mark] });
	}
	for (const { marks } of groups) {
		const kinds = new Set(marks.map((mark) => `${mark.author}${isResolved(mark) ? " resolved" : ""}`));
		const pin = document.createElement("div");
		pin.className = `pin ${kinds.size === 1 ? [...kinds][0] : "person"}${marks.length > 1 ? " many" : ""}`;
		pin.style.left = `${(timeOf(marks[0]) / total) * 100}%`;
		pin.dataset.ids = marks.map((mark) => mark.id).join(" ");
		pin.textContent = marks.length > 1 ? marks.map((mark) => mark.n).join("·") : isResolved(marks[0]) ? "✓" : String(marks[0].n);
		pin.title = marks.map((mark) => `#${mark.n} · ${whenOf(mark)} · ${mark.note || mark.ink?.label || mark.reading}`).join("\n");
		let turn = 0;
		pressable(pin, pin.title.split("\n")[0], () => pin.click());
		pin.addEventListener("click", () => {
			kit.reveal(marks[turn % marks.length].id);
			turn += 1;
		});
		pins.append(pin);
	}
};

/** Every mark, where it shows: bands on the track, numbered pins above it, and cards beside the picture. */
let marksDrawn = "";
const drawMarks = () => {
	const total = duration();
	const all = [...kit.state.marks.values()].map(({ mark }) => mark);
	// Polled, so it only touches the page when something about a mark changed.
	let key = `${total}|${filter}`;
	for (const mark of all) {
		key += `|${mark.id} ${mark.author} ${mark.n} ${mark.status} ${mark.answer ?? ""} ${mark.note ?? ""} ${mark.ink?.label ?? ""} ${mark.frame ? 1 : 0} ${mark.time?.from} ${mark.time?.to} ${mark.time?.at} ${mark.reading}`;
	}
	key += `|${sheet.clientWidth}`;
	if (key === marksDrawn) return;
	marksDrawn = key;
	bands.replaceChildren();
	pins.replaceChildren();
	if (total) {
		for (const mark of all) {
			const time = mark.time;
			if (!time) continue;
			const kind = `${mark.author}${isResolved(mark) ? " resolved" : ""}`;
			if (time.from !== undefined && time.to !== undefined) bands.append(regionFor(mark, kind, total));
		}
		drawPins(all, total);
	}
	// Each clip someone commented on carries the numbers of its marks.
	const byClip = new Map();
	for (const mark of all) {
		for (const target of mark.targets ?? []) {
			for (const id of target.items ?? (target.item ? [target.item] : [])) byClip.set(id, [...(byClip.get(id) ?? []), mark]);
		}
	}
	for (const [id, { clip }] of clipsByItem) {
		clip.querySelector(".tag")?.remove();
		const marks = byClip.get(id);
		clip.classList.toggle("marked", Boolean(marks));
		if (!marks) continue;
		const tag = document.createElement("span");
		tag.className = `tag ${marks.every(isResolved) ? "resolved" : marks[0].author}`;
		tag.textContent = marks.every(isResolved) ? "✓" : marks.map((mark) => mark.n).join("·");
		clip.append(tag);
	}
	// A mark Claude is still drawing has no number yet: it's the newest, so it goes after the others at its time.
	const ordered = all.sort((a, b) => (timeOf(a) ?? Infinity) - (timeOf(b) ?? Infinity) || (a.n || Infinity) - (b.n || Infinity));
	const shown = ordered.filter((mark) => filter === "all" || (filter === "resolved" ? isResolved(mark) : !isResolved(mark)));
	$(".side-head .count").textContent = String(all.length);
	cards.replaceChildren(...shown.map(cardFor));
	$(".empty-list").hidden = all.length > 0;
	markCurrent();
};

/** The cards of the marks at the playhead, lit: each at its own cut's moment. */
const markCurrent = () => {
	if (isImage) return;
	for (const card of cards.children) {
		const entry = kit.state.marks.get(card.dataset.id);
		card.classList.toggle("now", Boolean(entry && covering(entry.mark, clockOf(entry.mark))));
	}
};

for (const button of document.querySelectorAll(".filter button")) {
	button.addEventListener("click", () => {
		filter = button.dataset.filter;
		for (const other of document.querySelectorAll(".filter button")) other.classList.toggle("on", other === button);
		drawMarks();
	});
}

const sync = () => {
	const total = duration();
	$(".now-time").textContent = formatTime(isImage ? 0 : picture.currentTime);
	$(".total").textContent = formatTime(total);
	playhead.style.left = `${total ? (picture.currentTime / total) * 100 : 0}%`;
	drawPaint();
	markNow();
	markCurrent();
	kit.setVisibility(isVisible);
};

/** Ink on the picture shows at its moment; ink on the timeline while its stretch is in the timeline's window. */
const isVisible = (mark) => {
	// A mark on another cut has nothing under it to show on while that cut isn't compared.
	const cut = cutOf(mark);
	if (cut && other?.dataset.board !== cut) return false;
	if (isImage) return true;
	// At that cut's own moment, on another cut: a shorter one stays at its end while this one plays on.
	if (mark.time?.at !== undefined) return Math.abs((cut ? other.currentTime : picture.currentTime) - mark.time.at) < 0.3;
	if (mark.time?.from !== undefined && zoom > 1) {
		const shown = visibleTimes();
		return mark.time.to >= shown.from && mark.time.from <= shown.to;
	}
	return true;
};

const seekTo = (seconds) =>
	new Promise((resolve) => {
		if (isImage) return resolve();
		picture.pause();
		if (Math.abs(picture.currentTime - seconds) < 0.01) {
			sync();
			return resolve();
		}
		let timer = null;
		const done = () => {
			clearTimeout(timer);
			picture.removeEventListener("seeked", done);
			sync();
			resolve();
		};
		if (picture.error || picture.readyState === 0) {
			picture.currentTime = clamp(seconds, 0, duration());
			return done();
		}
		picture.addEventListener("seeked", done);
		timer = setTimeout(done, 1500);
		picture.currentTime = clamp(seconds, 0, duration());
	});

// --- The picture: where a region of the frame is ---------------------------------------------------------------------

/**
 * The part of a cut's element its picture actually fills (letterboxing aside), on the screen: this cut's, or the
 * compared cut's. Null when there's nothing to measure: a hidden element (a sound's), or a picture of no size.
 */
const pictureRect = (video = picture) => {
	const box = video.getBoundingClientRect();
	// The hub's size stands in for this cut's until the browser knows it; the compared cut has only its own.
	const known = video === picture ? info : {};
	const naturalWidth = video.videoWidth || video.naturalWidth || known.width || box.width;
	const naturalHeight = video.videoHeight || video.naturalHeight || known.height || box.height;
	if (!box.width || !box.height || !naturalWidth || !naturalHeight) return null;
	const scale = Math.min(box.width / naturalWidth, box.height / naturalHeight);
	const width = naturalWidth * scale;
	const height = naturalHeight * scale;
	return { x: box.left + (box.width - width) / 2, y: box.top + (box.height - height) / 2, width, height };
};

/** A region of a cut's frame on the screen, or null when the picture isn't there to hold it. */
const regionRect = (region, video = picture) => {
	const rect = pictureRect(video);
	if (!rect) return null;
	const area = region ?? { x: 0.45, y: 0.45, width: 0.1, height: 0.1 };
	return {
		x: rect.x + area.x * rect.width,
		y: rect.y + area.y * rect.height,
		width: area.width * rect.width,
		height: area.height * rect.height,
	};
};

const regionContext = (region) =>
	`x ${percent(region.x)}–${percent(region.x + region.width)}, y ${percent(region.y)}–${percent(region.y + region.height)} of the ${isImage ? "picture" : "frame"}`;

/** Where a region is, in words: "the left of the picture" on a picture, "the left of the frame" on a video. */
const placeOf = (region) => (isImage ? regionWords(region).replace(/the frame$/, "the picture") : regionWords(region));

/**
 * The frame a mark was made on, with the mark drawn on it as it looks (a box as a box, an arrow with its head), saved
 * by the hub for when Claude needs to look. It's the frame of the cut the mark is on: this one, or the compared cut.
 */
const snapshot = async (video, mark, client, tool = "pen") => {
	if (isAudio) return;
	const rect = pictureRect(video);
	if (!rect) return;
	try {
		const naturalWidth = video.videoWidth || video.naturalWidth;
		const naturalHeight = video.videoHeight || video.naturalHeight;
		if (!naturalWidth || !naturalHeight) return;
		const scale = Math.min(1, 960 / naturalWidth);
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(naturalWidth * scale);
		canvas.height = Math.round(naturalHeight * scale);
		const context = canvas.getContext("2d");
		context.drawImage(video, 0, 0, canvas.width, canvas.height);
		context.strokeStyle = kit.colors.person;
		context.lineWidth = Math.max(3, canvas.width / 240);
		context.lineCap = "round";
		context.lineJoin = "round";
		const at = (point) => ({ x: ((point.x - rect.x) / rect.width) * canvas.width, y: ((point.y - rect.y) / rect.height) * canvas.height });
		context.beginPath();
		if (tool === "box") {
			const a = at(client[0]);
			const b = at(client.at(-1));
			context.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
		} else if (tool === "arrow") {
			const a = at(client[0]);
			const b = at(client.at(-1));
			const angle = Math.atan2(b.y - a.y, b.x - a.x);
			const head = Math.max(14, canvas.width / 40);
			context.moveTo(a.x, a.y);
			context.lineTo(b.x, b.y);
			for (const side of [-1, 1]) {
				context.moveTo(b.x, b.y);
				context.lineTo(b.x - head * Math.cos(angle + side * 0.45), b.y - head * Math.sin(angle + side * 0.45));
			}
		} else {
			client.forEach((point, index) => {
				const { x, y } = at(point);
				if (index === 0) context.moveTo(x, y);
				else context.lineTo(x, y);
			});
		}
		context.stroke();
		await fetch("/api/frames", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mark: mark.id, image: canvas.toDataURL("image/jpeg", 0.86) }),
		});
	} catch {
		// A frame that can't be read leaves the mark in words alone.
	}
};

const isDrawingTool = () => kit.state.holding || kit.state.tool !== "pointer";

/** A stroke's points on the screen, from the page's, and the middle of what they cover. */
const onScreen = (points) => points.map((point) => ({ x: point.x - scrollX, y: point.y - scrollY }));
const middleOf = (client) => {
	const box = strokeBox(client);
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
const holdsPoint = (rect, point) => Boolean(rect) && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;

/** What Claude hears when it draws on a file that can't be shown, and what ink kept in place waits on. */
const nothingToDraw = () => ({ ok: false, error: `There's nothing to draw on: ${loadProblem}` });

/** The cut a mark is on when it isn't this one: the compared cut's board, kept with its target. */
const cutOf = (mark) => [...(mark.targets ?? []), mark.ink?.target].find((target) => target?.cut && target.cut !== board)?.cut;

/**
 * Where a mark's own cut is now: the compared cut's time for a mark on it while it's compared, which stays at that
 * cut's end when it's the shorter one, else this cut's.
 */
const clockOf = (mark) => {
	if (!other) return picture.currentTime;
	const cut = cutOf(mark);
	return cut && other.dataset.board === cut ? other.currentTime : picture.currentTime;
};

/** A video whose size is known, or as known as it gets in a moment: what a region on it is measured against. */
const measurable = (video) =>
	video.readyState >= 1
		? Promise.resolve()
		: new Promise((done) => {
				video.addEventListener("loadedmetadata", done, { once: true });
				setTimeout(done, 2000);
			});

/**
 * A stroke on a cut's picture, read into words: the part of the frame it marks, at that cut's own moment. On the
 * compared cut the words name the cut, its board is kept with the target, and the photo is of that cut.
 */
const readFrame = (video, tool, client) => {
	const rect = pictureRect(video);
	if (!rect) return null;
	const norm = client.map((point) => ({
		x: clamp((point.x - rect.x) / rect.width, 0, 1),
		y: clamp((point.y - rect.y) / rect.height, 0, 1),
	}));
	const shape = tool === "pen" ? classifyStroke(client) : tool;
	const verb = tool === "pen" ? markVerb(shape, client) : { arrow: "pointed at", box: "boxed", text: "wrote on" }[tool];
	const pointed = tool === "arrow" || tool === "text" || shape === "tap" || (shape === "line" && !isFlat(client));
	const end = norm.at(-1);
	const box = strokeBox(tool === "box" ? [norm[0], end] : norm);
	const region = pointed
		? { x: clamp(end.x - 0.04, 0, 0.92), y: clamp(end.y - 0.04, 0, 0.92), width: 0.08, height: 0.08 }
		: box;
	const cut = video === picture ? null : { id: video.dataset.board, title: video.dataset.title };
	const at = isImage ? undefined : video.currentTime;
	const when = at === undefined ? "" : ` at ${formatTime(at)}`;
	const where = placeOf(region);
	return {
		kind: shape,
		reading: `${verb} ${where}${cut ? ` of "${cut.title}"` : ""}${when}`,
		context: `${verb} ${where}${cut ? ` of the compared cut "${cut.title}"` : ""}${when} (${regionContext(region)}${isShader ? shaderWords(region) : ""})`,
		targets: [{ frame: true, ...(cut ? { cut: cut.id } : {}), at, region }],
		time: at === undefined ? undefined : { at },
		// The edit's tracks are this cut's: what's under the playhead says nothing about another cut.
		covers: at === undefined || cut ? undefined : coversOf(at),
		region,
		anchor: video,
		afterMark: (mark) => snapshot(video, mark, client, tool),
	};
};

/** What Claude hears when it names the picture of what isn't one: a video's changes as it plays, a sound has none. */
const notAPicture = () =>
	isAudio
		? "A sound has no picture: name a moment of it (@21.4) or a stretch (@18.6-25.1)."
		: `A ${isShader ? "shader's" : "video's"} picture changes as it plays: name a moment of it, @21.4, with --region x,y,w,h for part of the frame.`;

/**
 * What Claude names on a picture: all of it (picture), or part of it with a region. It has no time, so a moment named
 * on it (@0, from before the picture had a name of its own) is the picture too, and a stretch has nothing to mark.
 */
const pictureTarget = (target) => {
	if (target.from !== undefined) return { ok: false, error: `A picture has no time to mark a stretch of. ${PICTURE_DRAW}` };
	if (!target.picture && target.at === undefined && !target.region) return null;
	if (loadProblem) return nothingToDraw();
	const region = target.region ?? null;
	const where = region ? placeOf(region) : "the picture";
	return {
		ok: true,
		key: `picture:${JSON.stringify(region)}`,
		rects: () => {
			const rect = regionRect(region ?? { x: 0, y: 0, width: 1, height: 1 });
			return rect ? [rect] : [];
		},
		description: { human: where, context: region ? `${where} (${regionContext(region)})` : "the whole picture" },
		stored: { picture: true, ...(region ? { region } : {}) },
	};
};

// A moment Claude names on a picture (@0 --region, from before the picture had a name) is the picture, so the mark has
// no time to keep: it's kept, read and listed as one drawn on picture is.
if (isImage) {
	const asPicture = (target) => (target?.at !== undefined ? { picture: true, ...(target.region ? { region: target.region } : {}) } : target);
	kit.onCommand("draw", (cmd) => kit.draw({ ...cmd, target: asPicture(cmd.target), from: asPicture(cmd.from) }));
}

kit.registerSurface(frame, {
	/** A mark picked from the list: the video goes to its moment (a stretch's start), so the mark shows. */
	reveal: async (mark) => {
		if (isImage) return;
		// A mark on another cut shows on that cut: it's compared again first, when it isn't now.
		const cut = cutOf(mark);
		if (cut && other?.dataset.board !== cut) {
			await compareWith(cut);
			if (other?.dataset.board === cut) await measurable(other);
		}
		const moment = mark.time?.at ?? (mark.time?.from !== undefined ? mark.time.from + 0.01 : undefined);
		if (moment !== undefined && Math.abs(picture.currentTime - moment) > 0.02) await seekTo(moment);
		if (moment !== undefined && zoom > 1) {
			const x = xAtTime(moment);
			const { left, width } = visibleTrack();
			if (x < left || x > left + width) scroller.scrollLeft += x - left - width * 0.2;
		}
		flash(mark.id);
	},
	readStroke: ({ tool, points }) => {
		// Nothing on the stage to mark: what's there instead says why.
		if (loadProblem) {
			kit.toast(loadProblem);
			return false;
		}
		if (isAudio) {
			kit.toast("A sound is marked on its timeline: drag along it to select a stretch");
			return false;
		}
		const client = onScreen(points);
		// Wiped, the compared cut shows left of the handle: a stroke whose middle is there is on that cut.
		const rect = pictureRect();
		if (rect && mode === "wipe" && other && middleOf(client).x < rect.x + wipeShare * rect.width) return readFrame(other, tool, client);
		return readFrame(picture, tool, client);
	},
	// The video goes to the moment only for a fresh draw: keeping ink in place never pauses or moves it.
	resolveTarget: async (target, { reveal = false } = {}) => {
		if (isImage) return pictureTarget(target);
		if (target.picture) return { ok: false, error: notAPicture() };
		// A sound has no picture: a moment of it is on its timeline, which the track answers.
		if (isAudio) return null;
		if (target.at === undefined) return null;
		if (loadProblem) return nothingToDraw();
		// On the compared cut: a fresh draw compares with it first; ink kept in place waits until it's compared.
		const cut = target.cut && target.cut !== board ? String(target.cut) : null;
		const compared = () => !cut || other?.dataset.board === cut;
		const elsewhere = { ok: false, error: `That's on another cut (${cut}), which isn't being compared now.` };
		if (!compared() && reveal) await compareWith(cut);
		if (!compared()) return elsewhere;
		if (cut) await measurable(other);
		if (reveal && target.at !== undefined) await seekTo(target.at);
		// The compare stopped, or went to another cut, while it waited: there's nothing of that cut to draw on now.
		if (!compared()) return elsewhere;
		const title = cut ? other.dataset.title : "";
		const region = target.region ?? { x: 0.42, y: 0.42, width: 0.16, height: 0.16 };
		const when = ` at ${formatTime(target.at)}`;
		// Measured on whichever element shows the cut now: comparing again makes a new one.
		const shown = () => (cut ? (other?.dataset.board === cut ? other : null) : picture);
		return {
			ok: true,
			key: `frame:${cut ? `${cut}:` : ""}${target.at}:${JSON.stringify(region)}`,
			rects: () => {
				const video = shown();
				const rect = video ? regionRect(region, video) : null;
				return rect ? [rect] : [];
			},
			description: {
				human: `${regionWords(region)}${cut ? ` of "${title}"` : ""}${when}`,
				context: `${regionWords(region)}${cut ? ` of the compared cut "${title}"` : ""}${when} (${regionContext(region)})`,
			},
			stored: { at: target.at, region, ...(cut ? { cut } : {}) },
		};
	},
});

/** Where a clip is on the screen: on its lane when the tracks show, else its stretch on the compact track. */
const clipRects = (found) => {
	if (expanded) {
		const rect = found.clip.getBoundingClientRect();
		return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
	}
	return stretchRect(found.item.start, found.item.end);
};

/** A stretch of the track on the screen, cut to the part inside the timeline's window. */
const stretchRect = (from, to) => {
	const rect = trackRect();
	const { left, right } = visibleTrack();
	const start = clamp(xAtTime(from), left, right);
	const end = clamp(xAtTime(to), left, right);
	return { x: start, y: rect.top + 4, width: Math.max(4, end - start), height: rect.height - 8 };
};

kit.registerSurface(lanes, {
	resolveTarget: async (target, { reveal = false } = {}) => {
		const ids = target.items ?? (target.item ? [target.item] : null);
		if (!ids) return null;
		if (loadProblem) return nothingToDraw();
		const found = ids.map((id) => clipsByItem.get(id));
		const missing = ids.find((_, index) => !found[index]);
		if (missing) return { ok: false, error: `No item ${missing} in this edit. The outline lists them.` };
		if (reveal) await seekTo(found[0].item.start + 0.01);
		const named = found.map(({ item, track }) => `the ${ROLES[track.kind] ?? "item"} ${item.id}${item.label && item.label !== item.id ? ` "${item.label}"` : ""}`);
		return {
			ok: true,
			// The timeline shows its marks itself, as regions with their comments: no ink over it.
			drawsItself: true,
			element: expanded && found.length === 1 ? found[0].clip : track,
			key: `item:${ids.join(",")}`,
			rects: () => found.map(clipRects),
			description: {
				human: named.join(", "),
				context: found.map(({ item, track }) => `the ${ROLES[track.kind] ?? "item"} ${itemWords(item)} [item:${item.id}]`).join("; "),
			},
			stored: target.items ? { items: ids } : { item: ids[0] },
		};
	},
});

kit.registerSurface(track, {
	// A pen along the timeline selects the stretch it spans, as a drag does: the comment box opens on it. Words written
	// on it with the text tool are marked as on the rest of the page.
	readStroke: ({ tool, points }) => {
		if (tool === "text") return null;
		const xs = points.map((point) => point.x - scrollX);
		const from = timeAtX(Math.min(...xs));
		const to = timeAtX(Math.max(...xs));
		if (to - from < 0.05) return false;
		queueMicrotask(() => choose(from, to));
		return false;
	},
	resolveTarget: async (target, { reveal = false } = {}) => {
		if (loadProblem && (target.from !== undefined || (isAudio && target.at !== undefined))) return nothingToDraw();
		// A moment of a sound: the sliver of its timeline round it, with the playhead taken there for a fresh draw.
		if (isAudio && target.at !== undefined && target.from === undefined) {
			const from = clamp(target.at - 0.05, 0, duration());
			const to = clamp(target.at + 0.05, 0, duration());
			if (reveal) await seekTo(target.at);
			return {
				ok: true,
				drawsItself: true,
				element: track,
				key: `at:${target.at}`,
				rects: () => [stretchRect(from, to)],
				description: { human: `the moment ${formatTime(target.at)}`, context: `the moment ${formatTime(target.at)} of the sound${soundOf(from, to)}` },
				stored: { at: target.at },
			};
		}
		if (target.from === undefined || target.to === undefined) return null;
		const words = stretchWords(target.from, target.to);
		return {
			ok: true,
			drawsItself: true,
			element: track,
			key: `range:${target.from}-${target.to}`,
			rects: () => [stretchRect(target.from, target.to)],
			description: words,
			stored: { from: target.from, to: target.to },
		};
	},
});

// Side by side, the compared cut has a frame of its own: a stroke on it reads as that cut, at its own moment. It's
// registered once, as a surface stays for the page's life, and stands aside while nothing is compared side by side.
kit.registerSurface(stage, {
	readStroke: ({ tool, points }) => {
		if (!other || mode !== "side") return null;
		const client = onScreen(points);
		if (!holdsPoint(otherFrame.getBoundingClientRect(), middleOf(client))) return null;
		return readFrame(other, tool, client);
	},
});

// Pause as soon as a pen touches a picture, this cut's or the compared one's, so the stroke lands on one frame of each.
document.addEventListener(
	"pointerdown",
	(event) => {
		if (isImage || !isDrawingTool()) return;
		const point = { x: event.clientX, y: event.clientY };
		if (holdsPoint(pictureRect(), point) || (other && holdsPoint(pictureRect(other), point))) {
			picture.pause();
			other?.pause();
		}
	},
	true
);

// --- Selecting on the timeline, and the comment box ------------------------------------------------------------------

/** Times an edge snaps to: the ends, the playhead, every cut and clip of the edit, and the marks. */
const snapTimes = () => {
	const times = [0, duration()];
	if (!isImage) times.push(picture.currentTime);
	for (const { item } of clipsByItem.values()) times.push(item.start, item.end);
	for (const { mark } of kit.state.marks.values()) {
		if (mark.time?.at !== undefined) times.push(mark.time.at);
		if (mark.time?.from !== undefined) times.push(mark.time.from, mark.time.to);
	}
	return times;
};

/** A time pulled onto whatever is within a few pixels of it; Alt lets it go anywhere. */
const snap = (t, { free = false, except = [] } = {}) => {
	const perSecond = trackRect().width / Math.max(duration(), 0.001);
	let best = null;
	if (!free) {
		for (const candidate of snapTimes()) {
			if (except.some((one) => Math.abs(one - candidate) < 1e-6)) continue;
			const away = Math.abs(candidate - t) * perSecond;
			if (away < 8 && (!best || away < best.away)) best = { t: candidate, away };
		}
	}
	snapline.hidden = !best;
	if (best) snapline.style.left = `${(best.t / duration()) * 100}%`;
	return best ? best.t : t;
};

const timeLabel = (seconds) => formatTime(seconds);

/** The selection where it is now: its band, its edges' times, and how long it is. */
const placeSelection = () => {
	if (!chosen || !duration()) {
		selection.hidden = true;
		return;
	}
	const total = duration();
	selection.hidden = false;
	selection.classList.toggle("items", chosen.items.length > 0);
	selection.style.left = `${(chosen.from / total) * 100}%`;
	selection.style.width = `${((chosen.to - chosen.from) / total) * 100}%`;
	selection.querySelector(".in b").textContent = timeLabel(chosen.from);
	selection.querySelector(".out b").textContent = timeLabel(chosen.to);
	const length = selection.querySelector(".length");
	length.textContent = `${(chosen.to - chosen.from).toFixed(2)} s`;
	length.hidden = (chosen.to - chosen.from) * (trackRect().width / total) < 64;
	for (const [id, { clip }] of clipsByItem) clip.classList.toggle("chosen", chosen.items.includes(id));
	placeComposer();
};

const composer = $(".composer");
const composerInput = composer.querySelector("input");

/** What the comment box says it's about: the clip, the clips, or the stretch. */
const choiceWords = () => {
	const span = `${formatTime(chosen.from)} – ${formatTime(chosen.to)}`;
	if (chosen.items.length === 1) {
		const found = clipsByItem.get(chosen.items[0]);
		if (found) {
			const { item, track } = found;
			return [`${track.label} · `, `${item.id}${item.label && item.label !== item.id ? ` · ${item.label}` : ""}`, ` · ${span}`];
		}
	}
	if (chosen.items.length > 1) return ["", `${chosen.items.length} clips`, ` · ${span}`];
	return ["", span, ` · ${(chosen.to - chosen.from).toFixed(2)} s`];
};

/** The comment box, above what's selected: over a clip when the tracks show, else over the stretch. */
const placeComposer = () => {
	if (composer.hidden || !chosen) return;
	const [before, strong, after] = choiceWords();
	const words = composer.querySelector(".what-words");
	words.replaceChildren(before, Object.assign(document.createElement("b"), { textContent: strong }), after);
	const target = stretchRect(chosen.from, chosen.to);
	const width = composer.offsetWidth;
	const height = composer.offsetHeight;
	const left = clamp(target.x + target.width / 2 - width / 2, 12, innerWidth - width - 12);
	// Above the timeline, over the bottom of the picture: never over the lanes, whichever clip it's about.
	const top = Math.max(56, timelineEl.getBoundingClientRect().top - 2 - height);
	Object.assign(composer.style, { left: `${left}px`, top: `${top}px` });
};

/** What the comment box asks, by what's selected. */
const askFor = () =>
	chosen.items.length > 1 ? "What should change in these clips?" : chosen.items.length ? "What should change in this clip?" : "What should change here?";

/** Opens the comment box on the selection. What's typed stays until it's added or cancelled, whatever's selected. */
const openComposer = () => {
	composer.hidden = false;
	composerInput.placeholder = askFor();
	placeComposer();
	composerInput.focus({ preventScroll: true });
};

const closeComposer = () => {
	composer.hidden = true;
	composerInput.blur();
};

/** Selects a stretch to comment on. */
const choose = (from, to, { items = [], compose = true } = {}) => {
	if (to < from) [from, to] = [to, from];
	chosen = { from: clamp(from, 0, duration()), to: clamp(to, 0, duration()), items };
	placeSelection();
	if (compose) openComposer();
};

/** Selects clips of the edit to comment on: the stretch they span, and each clip outlined. */
const chooseItems = (ids) => {
	const found = ids.map((id) => clipsByItem.get(id)).filter(Boolean);
	if (!found.length) return;
	choose(Math.min(...found.map(({ item }) => item.start)), Math.max(...found.map(({ item }) => item.end)), { items: found.map(({ item }) => item.id) });
};

const clearSelection = () => {
	chosen = null;
	snapline.hidden = true;
	composerInput.value = "";
	closeComposer();
	placeSelection();
	if (loop?.chosen) setLoop(null);
	playOnce = null;
};

/** The selection made a mark, with the comment as its note; ⌘↵ sends it to Claude at once. */
const commit = async ({ sendNow = false } = {}) => {
	if (!chosen) return;
	const note = composerInput.value.trim();
	const { from, to, items } = chosen;
	let partial;
	if (items.length) {
		const found = items.map((id) => clipsByItem.get(id)).filter(Boolean);
		const named = found.map(({ item, track }) => `the ${ROLES[track.kind] ?? "item"} ${item.id}${item.label && item.label !== item.id ? ` "${item.label}"` : ""} on ${track.label}`);
		partial = {
			kind: "item",
			reading: `commented on ${named.join(", ")}`,
			context: `commented on ${found.map(({ item, track }) => `the ${ROLES[track.kind] ?? "item"} ${itemWords(item)} on the ${track.label} track [item:${item.id}]`).join("; ")}`,
			time: { from, to },
			targets: found.map(({ item }) => ({ item: item.id })),
			ink: { kind: "box", target: found.length === 1 ? { item: found[0].item.id } : { items: found.map(({ item }) => item.id) } },
		};
	} else {
		const words = stretchWords(from, to);
		partial = {
			kind: "range",
			reading: `marked ${words.human}`,
			context: `marked ${words.context}`,
			covers: coversOf(from, to),
			time: { from, to },
			ink: { kind: "range", target: { from, to } },
		};
	}
	if (note) partial.note = note;
	clearSelection();
	const mark = await kit.addMark(partial, { edit: false });
	if (sendNow) kit.send([mark.id]);
	drawMarks();
};

composer.querySelector("form").addEventListener("submit", (event) => {
	event.preventDefault();
	commit();
});
composer.querySelector(".close").addEventListener("click", clearSelection);
composerInput.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		clearSelection();
	} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		event.stopPropagation();
		commit({ sendNow: true });
	} else if (!composerInput.value && (event.key === " " || event.key === "ArrowLeft" || event.key === "ArrowRight")) {
		// With nothing typed yet, Space and the arrows still play and step, as they do everywhere else.
		event.preventDefault();
		if (event.key === " ") togglePlay();
		else stepFrames(event.key === "ArrowLeft" ? -1 : 1);
	}
});
composer.querySelector(".play-sel").addEventListener("click", () => {
	if (!chosen) return;
	playOnce = { to: chosen.to };
	seekTo(chosen.from).then(play);
});
composer.querySelector(".loop-sel").addEventListener("click", () => {
	if (!chosen) return;
	setLoop(loop?.chosen ? null : { from: chosen.from, to: chosen.to, chosen: true });
});

/**
 * Dragging on the track: a click seeks, a drag selects a stretch (its ends snapping to cuts and marks), and a
 * double-click selects the shot there. The selection's edges drag on their own; so does the playhead's head.
 */
let drag = null;
track.addEventListener("pointerdown", (event) => {
	if (event.button !== 0 || !duration()) return;
	track.setPointerCapture(event.pointerId);
	drag = { start: event.clientX, now: event.clientX, moved: false };
});
track.addEventListener("pointermove", (event) => {
	const rect = trackRect();
	hoverTime.style.display = drag?.moved ? "none" : "block";
	hoverTime.style.left = `${event.clientX - rect.left}px`;
	hoverTime.textContent = formatTime(timeAtX(event.clientX));
	if (!drag) return;
	drag.now = event.clientX;
	if (!drag.moved && Math.abs(drag.now - drag.start) < 4) return;
	if (!drag.moved) {
		drag.moved = true;
		drag.from = snap(timeAtX(drag.start), { free: event.altKey });
		closeComposer();
	}
	const to = snap(timeAtX(drag.now), { free: event.altKey });
	chosen = { from: Math.min(drag.from, to), to: Math.max(drag.from, to), items: [] };
	placeSelection();
});
track.addEventListener("pointerleave", () => {
	hoverTime.style.display = "none";
});
track.addEventListener("pointerup", async (event) => {
	if (!drag) return;
	const { moved } = drag;
	drag = null;
	snapline.hidden = true;
	if (!moved) {
		// A click outside the selection lets it go, unless there's a comment typed on it; inside, it moves the playhead.
		const t = timeAtX(event.clientX);
		if (chosen && (t < chosen.from || t > chosen.to) && !composerInput.value.trim()) clearSelection();
		await seekTo(t);
		return;
	}
	if (!chosen || chosen.to - chosen.from < 0.05) return clearSelection();
	openComposer();
});
track.addEventListener("dblclick", (event) => {
	const shots = timeline?.tracks.find((one) => one.kind === "video");
	const t = timeAtX(event.clientX);
	const shot = shots?.items.find((item) => item.start <= t && item.end > t);
	if (shot) chooseItems([shot.id]);
});

/** Drags an edge of the selection, or the playhead, with the pointer. */
const dragAlong = (event, move) => {
	event.preventDefault();
	event.stopPropagation();
	const target = event.currentTarget;
	target.setPointerCapture(event.pointerId);
	const onMove = (next) => move(next);
	const onUp = () => {
		target.removeEventListener("pointermove", onMove);
		snapline.hidden = true;
		placeComposer();
	};
	target.addEventListener("pointermove", onMove);
	target.addEventListener("pointerup", onUp, { once: true });
};
for (const edge of selection.querySelectorAll(".edge")) {
	edge.addEventListener("pointerdown", (event) =>
		dragAlong(event, (next) => {
			if (!chosen) return;
			const isIn = edge.classList.contains("in");
			const t = snap(timeAtX(next.clientX), { free: next.altKey, except: [isIn ? chosen.to : chosen.from] });
			// Moving an edge makes the selection a stretch of its own, no longer exactly the clips.
			chosen = { ...chosen, items: [], ...(isIn ? { from: Math.min(t, chosen.to - 0.05) } : { to: Math.max(t, chosen.from + 0.05) }) };
			placeSelection();
		})
	);
}
const scrub = (event) => {
	if (event.button !== 0 || !duration()) return;
	seekTo(timeAtX(event.clientX));
	dragAlong(event, (next) => {
		picture.currentTime = timeAtX(next.clientX);
		sync();
	});
};
$(".ruler").addEventListener("pointerdown", scrub);
playhead.querySelector(".head").addEventListener("pointerdown", scrub);

// --- Playing ------------------------------------------------------------------------------------------------------------

const playButton = $(".play");
const PLAY = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 5v14l12-7z" fill="currentColor"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>';
/** Whether there's anything to play: not a picture, nor a file that didn't load or can't be shown. */
const playable = () => !isImage && !picture.error && !loadProblem;
/** Plays from where the playhead is, when there's anything to play. */
const play = () => {
	if (playable()) picture.play()?.catch?.(() => {});
};
const togglePlay = () => {
	if (!playable()) return;
	if (picture.paused) play();
	else picture.pause();
};
playButton.addEventListener("click", togglePlay);
/**
 * While it plays, each frame: the loop goes round, the other cut keeps in step, and the playhead moves. One loop at a
 * time: a play that comes before the next frame (pause and play again) carries on with the frame already asked for.
 */
let following = 0;
const follow = () => {
	following = 0;
	keepUp();
	sync();
	if (!picture.paused) following = requestAnimationFrame(follow);
};
if (!isImage) {
	picture.addEventListener("click", () => {
		if (!isDrawingTool()) togglePlay();
	});
	picture.addEventListener("play", () => {
		playButton.innerHTML = PAUSE;
		playButton.setAttribute("aria-label", "Pause (space or K)");
		if (!following) following = requestAnimationFrame(follow);
	});
	picture.addEventListener("pause", () => {
		playButton.innerHTML = PLAY;
		playButton.setAttribute("aria-label", "Play (space or K)");
		sync();
	});
	picture.addEventListener("seeked", sync);
	picture.addEventListener("loadedmetadata", () => {
		drawRuler();
		drawLanes();
		sync();
		kit.relayout();
		// A recording that doesn't say how long it is (a screen or MediaRecorder WebM): a jump to the far end makes the
		// browser read it to the end and learn its length, then back to the start.
		if (picture.duration === Infinity) {
			picture.addEventListener(
				"durationchange",
				() => {
					picture.currentTime = 0;
					drawRuler();
					drawLanes();
					afterLayout();
				},
				{ once: true }
			);
			picture.currentTime = 1e9;
		}
	});
}

/** The viewer's own keys, which keep their jobs while the comment box waits for words. */
const VIEWER_KEYS = new Set([" ", "i", "o", "j", "k", "l", "m", ",", ".", "[", "]", "=", "+", "-", "_", "\\"]);
/**
 * A key that starts a comment: the box is open after I or O without the keyboard, and the key is a letter or a sign
 * that isn't one of the viewer's own (a capital is always words). ⌘, Ctrl and Alt chords and ? keep their jobs.
 */
const startsWords = (event) =>
	!composer.hidden &&
	document.activeElement !== composerInput &&
	event.key?.length === 1 &&
	!event.metaKey &&
	!event.ctrlKey &&
	!event.altKey &&
	event.key !== "?" &&
	!VIEWER_KEYS.has(event.key);
// The kit leaves such a key alone, where it can: it would otherwise switch a tool, hold the hover or clear the page.
kit.claimKeys?.(startsWords);
if (!isImage) {
	kit.addKeys?.(isAudio ? "The sound" : isShader ? "The shader" : "The video", [
		["<kbd>Space</kbd> <kbd>K</kbd>", "Play or pause"],
		["<kbd>J</kbd>", "Back 2 seconds"],
		["<kbd>L</kbd>", "Play; again for twice the speed"],
		["<kbd>←</kbd> <kbd>→</kbd>", "Back or on a frame (Shift: a second)"],
		["<kbd>,</kbd> <kbd>.</kbd>", "Back or on a frame"],
		["<kbd>I</kbd> <kbd>O</kbd>", "Select from or to the playhead, to comment on the stretch"],
		["<kbd>[</kbd> <kbd>]</kbd>", "The mark before or after the playhead"],
		...(info.audio ? [["<kbd>M</kbd>", "Sound off or on"]] : []),
		["<kbd>=</kbd> <kbd>−</kbd> <kbd>\\</kbd>", "Zoom the expanded timeline in, out, or to fit"],
	]);
}

addEventListener("keydown", (event) => {
	// Keys typed into a field (a note, the search) are words, not playback.
	// A note box that just closed (its key goes on to play or step) no longer counts.
	const typing = (node) =>
		node?.isConnected && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement || node.isContentEditable);
	if (event.composedPath().some(typing)) return;
	// The first letter of a comment, while the box waits for words: the box takes the keyboard, and the letter (not
	// prevented) lands in it.
	if (startsWords(event)) {
		composerInput.focus({ preventScroll: true });
		return;
	}
	// Space on a control the keyboard reached presses it (a menu item, Compare, a mode): the browser does that.
	if (pressesControl(event)) return;
	if (event.key === " ") {
		event.preventDefault();
		togglePlay();
	}
	if (event.key === "Escape" && chosen && !isDrawingTool() && !composerInput.value.trim()) clearSelection();
	if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
		event.preventDefault();
		const step = (event.shiftKey ? 1 : FRAME) * (event.key === "ArrowLeft" ? -1 : 1);
		seekTo(clamp(picture.currentTime + step, 0, duration()));
	}
	if (isImage || event.metaKey || event.ctrlKey || event.altKey) return;
	// J K L as in an editor: back, play or pause, on (L again plays faster); , and . a frame; M the sound.
	const key = event.key.toLowerCase();
	if (key === "k") togglePlay();
	if (key === "j") seekTo(clamp(picture.currentTime - 2, 0, duration()));
	if (key === "l") {
		if (picture.paused) togglePlay();
		else setSpeed(picture.playbackRate >= 2 ? 1 : 2);
	}
	if (key === ",") stepFrames(-1);
	if (key === ".") stepFrames(1);
	if (key === "m") toggleSound();
	// The comment box can take the keyboard on this key (once both ends are set): the letter isn't typed into it.
	if (key === "i" || key === "o") {
		event.preventDefault();
		setPoint(key);
	}
	if (event.key === "[" || event.key === "]") jumpToMark(event.key === "]" ? 1 : -1);
	// Zooming, as in an editor: = and − in and out, backslash to fit the whole length.
	if (expanded && (event.key === "=" || event.key === "+")) setZoom(zoom * 2);
	if (expanded && (event.key === "-" || event.key === "_")) setZoom(zoom / 2);
	if (expanded && event.key === "\\") setZoom(1);
});

/** [ and ]: the mark before the playhead, or after it, shown as clicking its card would. */
const jumpToMark = (direction) => {
	const t = picture.currentTime;
	const placed = [...kit.state.marks.values()]
		.map(({ mark }) => mark)
		.filter((mark) => timeOf(mark) !== undefined)
		.sort((a, b) => timeOf(a) - timeOf(b) || a.n - b.n);
	const next = direction > 0 ? placed.find((mark) => timeOf(mark) > t + 0.05) : placed.findLast((mark) => timeOf(mark) < t - 0.05);
	if (next) kit.reveal(next.id);
};

/** I and O, as in an editor: the selection starts or ends at the playhead; the other end stays, or goes to an end. */
const setPoint = (key) => {
	if (isImage || !duration()) return;
	const t = picture.currentTime;
	const from = key === "i" ? t : chosen && chosen.from < t - 0.05 ? chosen.from : 0;
	const to = key === "o" ? t : chosen && chosen.to > t + 0.05 ? chosen.to : duration();
	if (to - from < 0.05) return;
	// Which ends I and O have set on this selection.
	const set = { ...chosen?.set, [key]: true };
	chosen = { from, to, items: [], set };
	placeSelection();
	// The comment box opens without taking the keyboard, so O can follow I: the first letter typed then goes into it.
	// Once both ends are set it takes the keyboard, so a comment can start with any letter (Space and the arrows
	// still play and step while it's empty).
	composer.hidden = false;
	composerInput.placeholder = askFor();
	placeComposer();
	if (set.i && set.o) composerInput.focus({ preventScroll: true });
};

/** Everything that depends on the timeline's size, drawn again: after a resize, a zoom, or the tracks opening. */
const afterLayout = () => {
	measurePaint();
	drawRuler();
	drawPaint();
	marksDrawn = "";
	drawMarks();
	placeSelection();
	kit.setVisibility(isVisible);
	kit.relayout();
};
addEventListener("resize", afterLayout);

// --- Playing more closely: frames, speed, a loop, the sound ---------------------------------------------------------

const SPEEDS = [1, 1.5, 2, 0.5];
const speedButton = $(".speed");
const setSpeed = (speed) => {
	picture.playbackRate = speed;
	if (other) other.playbackRate = speed;
	speedButton.textContent = `${speed}×`;
	speedButton.classList.toggle("on", speed !== 1);
};
speedButton.addEventListener("click", () => setSpeed(SPEEDS[(SPEEDS.indexOf(picture.playbackRate) + 1) % SPEEDS.length] ?? 1));
const stepFrames = (frames) => seekTo(clamp(picture.currentTime + frames * FRAME, 0, duration()));
$(".back").addEventListener("click", () => stepFrames(-1));
$(".on-frame").addEventListener("click", () => stepFrames(1));

const soundButton = $(".sound-toggle");
const toggleSound = () => {
	picture.muted = !picture.muted;
	soundButton.textContent = picture.muted ? "🔇" : "🔊";
	soundButton.setAttribute("aria-label", picture.muted ? "Sound off (M)" : "Sound on (M)");
	soundButton.setAttribute("aria-pressed", String(picture.muted));
};
soundButton.setAttribute("aria-label", "Sound on (M)");
soundButton.addEventListener("click", toggleSound);

/** A stretch played over and over: the marked stretch under the playhead, else the edit's shot there. */
let loop = null;
const loopButton = $(".loop");
const stretchHere = (t) => {
	const marked = [...kit.state.marks.values()]
		.map(({ mark }) => mark.time)
		.find((time) => time?.from !== undefined && t >= time.from - 0.05 && t <= time.to);
	if (marked) return { from: marked.from, to: marked.to };
	const shots = timeline?.tracks.find((lane) => lane.kind === "video");
	const shot = shots?.items.find((item) => item.start <= t && item.end > t);
	return shot ? { from: shot.start, to: shot.end } : null;
};
/** A selection played once, by Play it: it stops at the selection's end. */
let playOnce = null;
const setLoop = (next) => {
	loop = next;
	loopButton.classList.toggle("on", Boolean(loop));
	composer.querySelector(".loop-sel").classList.toggle("on", Boolean(loop?.chosen));
	if (!loop) return;
	playOnce = null;
	if (picture.currentTime < loop.from || picture.currentTime >= loop.to) picture.currentTime = loop.from;
	if (picture.paused) play();
};
loopButton.addEventListener("click", () => {
	if (loop) return setLoop(null);
	if (chosen) return setLoop({ from: chosen.from, to: chosen.to, chosen: true });
	const stretch = stretchHere(picture.currentTime);
	if (!stretch) return kit.toast("Select a stretch, or put the playhead in a marked one, to loop it");
	setLoop(stretch);
});

/** Zoomed in, the timeline turns its page as the playhead reaches the edge, so the playhead stays in sight. */
const followPlayhead = () => {
	if (zoom <= 1 || picture.paused || drag) return;
	const x = xAtTime(picture.currentTime);
	const { left, width } = visibleTrack();
	if (x > left + width - 24 || x < left) scroller.scrollLeft += x - left - width * 0.1;
};

/** While playing: the loop goes round, Play it stops at its end, the other cut keeps in step, and the page turns. */
const keepUp = () => {
	if (loop?.chosen && chosen) Object.assign(loop, { from: chosen.from, to: chosen.to });
	if (loop && picture.currentTime >= loop.to) picture.currentTime = loop.from;
	if (playOnce && picture.currentTime >= playOnce.to) {
		playOnce = null;
		picture.pause();
	}
	followPlayhead();
	if (other && !picture.paused && picture.currentTime < (other.duration || Infinity)) {
		const gap = picture.currentTime - other.currentTime;
		if (Math.abs(gap) > 0.15) other.currentTime = picture.currentTime;
		else {
			// A small drift is taken up by the other cut's speed, as a seek would stutter: up to 5% faster or slower, in
			// steps of a percent, until the two are within half a frame. This cut's own speed is the one it's a share of.
			const nudge = Math.abs(gap) > FRAME / 2 ? Math.round(clamp(gap, -0.05, 0.05) * 100) / 100 : 0;
			const rate = picture.playbackRate * (1 + nudge);
			if (other.playbackRate !== rate) other.playbackRate = rate;
		}
	}
};

// --- Compare: another cut in step, side by side or wiped over this one ------------------------------------------------

let other = null;
let otherFrame = null;
let handle = null;
let mode = "side";
let wipeShare = 0.5;
const compareButton = $(".compare");
const menu = $(".menu");
const modes = $(".modes");

/** The other cut put exactly where this one is (or at its own end, when it's shorter), at this one's speed. */
const alignOther = () => {
	if (!other) return;
	const at = Math.min(picture.currentTime, other.duration || picture.currentTime);
	if (Math.abs(other.currentTime - at) > 0.001) other.currentTime = at;
	other.playbackRate = picture.playbackRate;
};

/** The wipe: the other cut shows left of the handle, over the visible picture, whatever its letterboxing. */
const placeWipe = () => {
	if (!other || !handle) return;
	const rect = pictureRect();
	if (!rect) return;
	const box = otherFrame.getBoundingClientRect();
	const thisLabel = frame.querySelector(".this-cut");
	const otherLabel = otherFrame.querySelector(".cut");
	if (mode !== "wipe") {
		// Side by side, each cut fills its half: the names sit in its corners.
		Object.assign(otherLabel.style, { left: "8px", top: "" });
		Object.assign(thisLabel.style, { right: "8px", top: "" });
		return;
	}
	// Wiped, the names sit on the picture's own corners, the old cut's on its side of the handle.
	const frameBox = frame.getBoundingClientRect();
	Object.assign(otherLabel.style, { left: `${rect.x - box.left + 8}px`, top: `${rect.y - box.top + 8}px` });
	Object.assign(thisLabel.style, { right: `${frameBox.right - rect.x - rect.width + 8}px`, top: `${rect.y - frameBox.top + 8}px` });
	const stageBox = stage.getBoundingClientRect();
	const cut = rect.x + wipeShare * rect.width;
	handle.style.left = `${cut - stageBox.left}px`;
	handle.style.top = `${rect.y - stageBox.top}px`;
	handle.style.height = `${rect.height}px`;
	otherFrame.style.clipPath = `inset(0 ${Math.max(0, box.right - cut)}px 0 0)`;
};

const setMode = (next) => {
	mode = next;
	stage.classList.toggle("side", Boolean(other) && mode === "side");
	stage.classList.toggle("wipe", Boolean(other) && mode === "wipe");
	for (const button of modes.querySelectorAll("button")) button.classList.toggle("on", button.dataset.mode === mode);
	if (otherFrame) otherFrame.style.clipPath = "";
	if (handle) handle.hidden = mode !== "wipe";
	requestAnimationFrame(() => {
		placeWipe();
		// Marks on the compared cut show while it's compared, and only then.
		kit.setVisibility(isVisible);
		kit.relayout();
	});
};
for (const button of modes.querySelectorAll("button")) button.addEventListener("click", () => setMode(button.dataset.mode));

const remember = (id) => {
	const url = new URL(location.href);
	if (id) url.searchParams.set("compare", id);
	else url.searchParams.delete("compare");
	history.replaceState(null, "", url);
};

/** What's said of a cut whose file has gone from where it was. */
const cutGone = (title) => `That cut isn't there any more: ${title ? `${title} was` : "it was"} moved or deleted`;

const compareWith = async (id) => {
	// A sound, a picture or a shader has no cut to play beside it, whatever the address or a mark asks, and nor does
	// a cut that can't be shown.
	if (!canCompare || loadProblem) return;
	const cut = await fetch(`/api/media/${id}`)
		.then((response) => (response.ok ? response.json() : null))
		.catch(() => null);
	if (!cut || !cut.mediaType?.startsWith("video")) return kit.toast("That cut can't be compared");
	if (cut.missing) return kit.toast(cutGone(cut.title));
	if (!other) {
		otherFrame = document.createElement("div");
		otherFrame.className = "other";
		other = document.createElement("video");
		// Its own id, so a mark drawn on it keeps to it, and never to this cut's video.
		Object.assign(other, { id: "compared-cut", muted: true, playsInline: true, preload: "auto" });
		// A cut that won't load (its file gone, or in a form this browser can't play) says so, and the compare stops
		// rather than leave half the stage black.
		const video = other;
		video.addEventListener("error", async () => {
			// An error from before the cut was changed: the new one's load has cleared it.
			if (!video.error) return;
			const failed = video.dataset.board;
			const gone = await isGone(failed);
			// Compared with another cut by now, or with none: there's nothing to stop.
			if (other !== video || video.dataset.board !== failed) return;
			kit.toast(gone ? cutGone(video.dataset.title) : `This browser can't play ${video.dataset.title}, so it can't be compared: export it as H.264 MP4 or VP9 WebM`);
			stopComparing();
		});
		otherFrame.append(other, Object.assign(document.createElement("span"), { className: "cut", style: "left: 8px" }));
		frame.append(Object.assign(document.createElement("span"), { className: "cut this-cut", style: "right: 8px", textContent: media.title }));
		stage.prepend(otherFrame);
		handle = document.createElement("div");
		handle.className = "handle";
		handle.title = "Drag to wipe between the cuts";
		handle.addEventListener("pointerdown", (event) => {
			event.preventDefault();
			event.stopPropagation();
			const move = (next) => {
				const rect = pictureRect();
				if (!rect) return;
				wipeShare = clamp((next.clientX - rect.x) / rect.width, 0, 1);
				placeWipe();
			};
			addEventListener("pointermove", move);
			addEventListener("pointerup", () => removeEventListener("pointermove", move), { once: true });
		});
		stage.append(handle);
		other.addEventListener("loadedmetadata", () => {
			other.currentTime = Math.min(picture.currentTime, other.duration || 0);
			placeWipe();
		});
	}
	other.src = `/media/${id}`;
	other.dataset.board = id;
	other.dataset.title = cut.title;
	other.playbackRate = picture.playbackRate;
	otherFrame.querySelector(".cut").textContent = cut.title;
	$(".other-name").textContent = cut.title;
	$(".versus").hidden = false;
	modes.hidden = false;
	compareButton.classList.add("on");
	compareButton.textContent = "Comparing";
	remember(id);
	setMode(mode);
	if (!picture.paused) other.play().catch(() => {});
};

const stopComparing = () => {
	otherFrame?.remove();
	handle?.remove();
	frame.querySelector(".this-cut")?.remove();
	other = otherFrame = handle = null;
	stage.classList.remove("side", "wipe");
	$(".versus").hidden = true;
	modes.hidden = true;
	compareButton.classList.remove("on");
	compareButton.textContent = "Compare";
	remember(null);
	requestAnimationFrame(() => {
		kit.setVisibility(isVisible);
		kit.relayout();
	});
};

/** The menu: other videos opened in this project, newest first; picking one plays it beside this. */
const openMenu = async () => {
	if (!canCompare || loadProblem) return;
	const { versions = [] } = await fetch(`/api/media/${board}/versions`)
		.then((response) => (response.ok ? response.json() : {}))
		.catch(() => ({}));
	const items = [];
	items.push(
		Object.assign(document.createElement("p"), {
			textContent: versions.length ? "Play another cut in step with this one:" : "No other videos in this project yet. Ask Claude to open the cut you want to compare.",
		})
	);
	for (const version of versions) {
		const item = document.createElement("button");
		item.type = "button";
		const current = other?.dataset.board === version.id;
		item.setAttribute("role", "menuitemradio");
		item.setAttribute("aria-checked", String(current));
		if (current) item.className = "on";
		item.append(Object.assign(document.createElement("span"), { textContent: version.title }), Object.assign(document.createElement("small"), { textContent: version.duration ? formatTime(version.duration) : "" }));
		item.addEventListener("click", () => {
			menu.hidden = true;
			compareWith(version.id);
		});
		items.push(item);
	}
	if (other) {
		const stop = Object.assign(document.createElement("button"), { type: "button", textContent: "Stop comparing" });
		stop.addEventListener("click", () => {
			menu.hidden = true;
			stopComparing();
		});
		items.push(stop);
	}
	menu.replaceChildren(...items);
	menu.hidden = false;
};
compareButton.addEventListener("click", (event) => {
	event.stopPropagation();
	if (!menu.hidden) menu.hidden = true;
	else openMenu();
});
addEventListener("click", (event) => {
	if (!menu.hidden && !event.composedPath().includes(menu)) menu.hidden = true;
});
addEventListener("resize", placeWipe);

if (!isImage) {
	// The end of a video: a loop to the end goes round; Play it ends there.
	picture.addEventListener("ended", () => {
		if (loop) {
			picture.currentTime = loop.from;
			picture.play()?.catch?.(() => {});
		}
		playOnce = null;
	});
	// A shader goes round by itself: a loop to its end starts again where it starts, and Play it stops.
	picture.addEventListener("wrapped", () => {
		if (loop) picture.currentTime = loop.from;
		else if (playOnce) {
			picture.pause();
			picture.currentTime = playOnce.to;
			playOnce = null;
		}
	});
	// The other cut starts and stops where this one does, to the frame: what drifted while playing doesn't stay.
	picture.addEventListener("play", () => {
		alignOther();
		other?.play().catch(() => {});
	});
	picture.addEventListener("pause", () => {
		other?.pause();
		alignOther();
	});
	picture.addEventListener("seeked", () => {
		alignOther();
		// Back inside a shorter cut that had played to its end: it plays on with this one.
		if (other?.paused && !picture.paused && picture.currentTime < (other.duration || Infinity)) other.play().catch(() => {});
	});
	picture.addEventListener("ratechange", () => {
		if (other) other.playbackRate = picture.playbackRate;
	});
	// A cut the address asks for that can't be compared (gone, or this is a sound or a shader) leaves the address.
	const asked = new URLSearchParams(location.search).get("compare");
	if (asked && asked !== board && canCompare) compareWith(asked).then(() => other || remember(null));
	else if (asked) remember(null);
}

// --- The timeline's size: compact, or expanded with every track and zoomable ---------------------------------------

const expandButton = $(".expand");
const zoomInput = $(".zoom-level");
const CHEVRON =
	'<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 10l5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const drawExpandButton = () => {
	const tracks = timeline?.tracks.length ?? 0;
	expandButton.innerHTML = CHEVRON;
	expandButton.append(expanded ? "Collapse" : tracks ? "Tracks" : "Expand");
	if (!expanded && tracks) expandButton.append(Object.assign(document.createElement("span"), { className: "n", textContent: String(tracks) }));
	expandButton.title = expanded
		? "Back to one compact timeline"
		: tracks
			? "A bigger timeline with the edit's tracks: click a clip to comment on it"
			: "A bigger timeline you can zoom into";
	expandButton.setAttribute("aria-expanded", String(expanded));
};

const setExpanded = (next) => {
	expanded = next;
	timelineEl.classList.toggle("expanded", expanded);
	$(".zoom").hidden = !expanded;
	if (!expanded) setZoom(1, { quiet: true });
	drawExpandButton();
	requestAnimationFrame(() => {
		afterLayout();
		placeWipe();
	});
};
expandButton.addEventListener("click", () => setExpanded(!expanded));

/** The most it zooms: about 160 pixels a second, and at least eight times, so a short clip zooms to its frames. */
const maxZoom = () => clamp(Math.max(8, (duration() * 160) / Math.max(1, scroller.clientWidth)), 1, 400);

/**
 * Zooms the timeline, keeping one moment where it is on the screen: the one under the pointer, else the playhead
 * when it's in view, else the middle of what's shown.
 */
const setZoom = (next, { anchor = null, quiet = false } = {}) => {
	const total = duration();
	if (!total) return;
	const { left, width } = visibleTrack();
	const shown = visibleTimes();
	const playheadShown = picture.currentTime >= shown.from && picture.currentTime <= shown.to;
	const time = anchor?.time ?? (playheadShown ? picture.currentTime : (shown.from + shown.to) / 2);
	const screenX = anchor?.x ?? clamp(xAtTime(time), left, left + width);
	zoom = clamp(next, 1, maxZoom());
	sheet.style.width = zoom > 1 ? `${zoom * 100}%` : "";
	const after = trackRect();
	scroller.scrollLeft += after.left + (time / total) * after.width - screenX;
	zoomInput.value = String(Math.round(maxZoom() > 1 ? (Math.log(zoom) / Math.log(maxZoom())) * 1000 : 0));
	if (!quiet) afterLayout();
};
zoomInput.addEventListener("input", () => setZoom(Math.exp((Number(zoomInput.value) / 1000) * Math.log(maxZoom()))));
$(".zoom-in").addEventListener("click", () => setZoom(zoom * 2));
$(".zoom-out").addEventListener("click", () => setZoom(zoom / 2));
$(".zoom-fit").addEventListener("click", () => setZoom(1));
// Pinching a trackpad, or ⌘ or Ctrl with the wheel, zooms round the pointer.
scroller.addEventListener(
	"wheel",
	(event) => {
		if (!expanded || !(event.ctrlKey || event.metaKey)) return;
		event.preventDefault();
		setZoom(zoom * Math.exp(-event.deltaY * 0.01), { anchor: { time: timeAtX(event.clientX), x: event.clientX } });
	},
	{ passive: false }
);
scroller.addEventListener(
	"scroll",
	() => {
		drawPaint();
		placeComposer();
		kit.setVisibility(isVisible);
		kit.relayout();
	},
	{ passive: true }
);

// --- A shader: its controls, its errors, its filmstrip, and taking new source in place ---------------------------------

const errorsPanel = Object.assign(document.createElement("div"), { className: "shader-errors", hidden: true });
if (isShader) frame.append(errorsPanel);

/** A colour as #rrggbb, from red, green and blue from 0 to 1. */
const hexOf = (rgb) => `#${rgb.map((part) => Math.round(Math.min(Math.max(part, 0), 1) * 255).toString(16).padStart(2, "0")).join("")}`;
const valueWords = (control) =>
	control.type === "vec3" ? hexOf(control.value) : control.type === "bool" ? (control.value ? "on" : "off") : String(Math.round(control.value * 1000) / 1000);

/** The average colour of a region of the picture as it is now. */
const colourIn = (region) => {
	try {
		const sample = document.createElement("canvas");
		sample.width = 12;
		sample.height = 12;
		const context = sample.getContext("2d", { willReadFrequently: true });
		const { width, height } = picture;
		context.drawImage(picture, region.x * width, region.y * height, Math.max(1, region.width * width), Math.max(1, region.height * height), 0, 0, 12, 12);
		const data = context.getImageData(0, 0, 12, 12).data;
		const sum = [0, 0, 0];
		for (let index = 0; index < data.length; index += 4) for (let part = 0; part < 3; part += 1) sum[part] += data[index + part];
		return hexOf(sum.map((total) => total / (data.length / 4) / 255));
	} catch {
		return null;
	}
};

/** What a mark on a shader adds for Claude: where in uv (y up, as the shader sees it), the controls, the colour there. */
const shaderWords = (region) => {
	const fixed = (value) => value.toFixed(2);
	const parts = [`uv x ${fixed(region.x)}–${fixed(region.x + region.width)}, y ${fixed(1 - region.y - region.height)}–${fixed(1 - region.y)}`];
	const controls = picture.shader.controls;
	if (controls.length) parts.push(controls.map((control) => `${control.name} ${valueWords(control)}`).join(", "));
	const colour = colourIn(region);
	if (colour) parts.push(`averages ${colour} there`);
	if (shownVersion) parts.push(`on version ${shownVersion} of the shader`);
	return `; ${parts.join("; ")}`;
};

/** The shader for Claude's outline: its form, its time and size, its controls, and whether it compiles. */
const shaderOutline = () => {
	const { form, errors, controls } = picture.shader;
	const lines = [`Shader (${form || "not compiled"}): ${formatTime(duration())} round and round at ${info.width}×${info.height}${shownVersion ? `, showing version ${shownVersion}` : ""}.`];
	if (controls.length) lines.push(`Controls: ${controls.map((control) => `${control.name} = ${valueWords(control)} (${control.note})`).join("; ")}`);
	lines.push(errors.length ? `It doesn't compile: ${errors.map((one) => `${one.line ? `line ${one.line}: ` : ""}${one.message}`).join(" | ")}` : "It compiles.");
	return lines;
};

/** Beside the picture: a slider for each control the shader offers, a colour well for a colour, a switch for a bool. */
const drawControls = () => {
	const { controls } = picture.shader;
	nowPanel.hidden = controls.length === 0;
	if (!controls.length) return;
	const rows = [Object.assign(document.createElement("h2"), { textContent: "Controls" })];
	for (const control of controls) {
		const row = document.createElement("label");
		row.className = "row control";
		const name = Object.assign(document.createElement("span"), { textContent: control.name, title: control.note });
		const shown = Object.assign(document.createElement("output"), { textContent: valueWords(control) });
		let input;
		if (control.type === "vec3") {
			input = Object.assign(document.createElement("input"), { type: "color", value: hexOf(control.value) });
			input.addEventListener("input", () => {
				const rgb = input.value.slice(1).match(/../g).map((pair) => parseInt(pair, 16) / 255);
				picture.setControl(control.name, rgb);
				shown.textContent = input.value;
			});
		} else if (control.type === "bool") {
			input = Object.assign(document.createElement("input"), { type: "checkbox", checked: Boolean(control.value) });
			input.addEventListener("input", () => {
				picture.setControl(control.name, input.checked ? 1 : 0);
				shown.textContent = input.checked ? "on" : "off";
			});
		} else {
			const low = Math.min(control.from, control.to);
			const high = Math.max(control.from, control.to);
			input = Object.assign(document.createElement("input"), {
				type: "range",
				min: String(low),
				max: String(high),
				step: control.type === "int" ? "1" : String((high - low) / 500 || 0.001),
				value: String(control.value),
			});
			input.addEventListener("input", () => {
				picture.setControl(control.name, Number(input.value));
				shown.textContent = valueWords({ ...control, value: Number(input.value) });
			});
		}
		row.append(name, input, shown);
		rows.push(row);
	}
	nowPanel.replaceChildren(...rows);
};

/** The filmstrip again, a little after the source or a control settles. */
let stripTimer = null;
const redrawStrip = () => {
	clearTimeout(stripTimer);
	stripTimer = setTimeout(() => {
		const { source, controls } = picture.shader;
		const sheet = filmstripOf(source, {
			width: info.width,
			height: info.height,
			duration: duration(),
			controls: new Map(controls.map((control) => [control.name, control.value])),
		});
		if (!sheet) return;
		filmstrip = sheet;
		stripUrl = sheet.toDataURL("image/jpeg", 0.82);
		drawPaint();
		marksDrawn = "";
		drawMarks();
	}, 250);
};

if (isShader) {
	picture.addEventListener("compiled", (event) => {
		const { ok, errors } = event.detail;
		errorsPanel.hidden = ok;
		errorsPanel.replaceChildren(
			Object.assign(document.createElement("h3"), { textContent: "The shader doesn't compile" }),
			...errors.map((one) => Object.assign(document.createElement("p"), { textContent: `${one.line ? `Line ${one.line}: ` : ""}${one.message}` })),
			Object.assign(document.createElement("small"), { textContent: picture.readyState ? "The last version that compiled is still drawing." : "" })
		);
		if (!ok) return;
		drawControls();
		redrawStrip();
		sync();
	});
	picture.addEventListener("controlchange", redrawStrip);
	// Claude changed the file: it compiles in place, at the same moment, with the controls where they were. A file
	// back where it was after it had gone gives the stage back to the shader, even with an error in it to fix.
	kit.onReload(async () => {
		if ((await picture.load(`/media/${board}`)) !== null) clearProblem();
	});
}

// --- A file that can't be shown: gone from where it was, or in a form this browser can't read ------------------------

/** What's become of the file, told where the picture would be, in a toast, and in Claude's outline. */
const showProblem = (why) => {
	loadProblem = why;
	frame.querySelector(".media-error")?.remove();
	frame.append(Object.assign(document.createElement("div"), { className: "media-error", textContent: why }));
	// A shader whose file went while it played stops, as nothing can pause it once Play is off. A picture that can't
	// be shown draws nothing of its own, rather than the browser's broken-image box round the notice.
	if (isImage) picture.style.visibility = "hidden";
	else picture.pause();
	for (const button of [playButton, loopButton]) button.disabled = true;
	// Another cut can't play in step with one that doesn't play.
	if (other) stopComparing();
	menu.hidden = true;
	$(".compare-wrap").hidden = true;
	kit.toast(why);
};
const clearProblem = () => {
	if (!loadProblem) return;
	loadProblem = null;
	frame.querySelector(".media-error")?.remove();
	for (const button of [playButton, loopButton]) button.disabled = false;
	$(".compare-wrap").hidden = !canCompare;
};
const goneWords = () =>
	`${media.title} ${media.file ? `isn't at ${media.file}` : "isn't there"} any more: it was moved or deleted. Open it again from where it is now.`;

// The hub knew the file was gone before anything asked for it.
if (media.missing) showProblem(goneWords());
picture.addEventListener("error", async () => {
	// A source the hub can't find fails as one this browser can't read does (both are error 4): the hub tells which.
	if (await isGone(board)) return showProblem(goneWords());
	if (isImage) return showProblem(`This browser can't show ${media.title}: the file is damaged, or isn't the kind of picture its name says. Export it again as PNG or JPEG.`);
	if (isShader) return showProblem(`Couldn't read ${media.title}: ContextPen didn't send it. Reload the page to try again.`);
	const code = picture.error?.code;
	showProblem(
		code === 3 || code === 4
			? `This browser can't play ${media.title}: its video or sound is in a format it doesn't read (ProRes and HEVC often aren't). Export it as H.264 MP4 or VP9 WebM.`
			: `Couldn't load ${media.title}: reading the file broke off. Reload the page to try again.`
	);
});

// --- What the hub knows about the media: a filmstrip and a waveform ---------------------------------------------------

if (!isImage) {
	if (info.video && !isShader && !media.missing) {
		filmstrip = new Image();
		filmstrip.addEventListener("load", drawPaint);
		filmstrip.src = stripUrl;
	}
	if (info.audio && !media.missing) {
		fetch(`/api/media/${board}/peaks`)
			.then((response) => response.json())
			.then((data) => {
				peaks = data.peaks ?? [];
				drawPaint();
			})
			.catch(() => {});
	}
	if (timeline) {
		$(".hint").innerHTML =
			"Drag along the timeline to comment on a stretch · double-click a shot · <kbd>I</kbd> <kbd>O</kbd> in and out · <kbd>[</kbd> <kbd>]</kbd> marks · <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd>";
	}
	drawRuler();
	drawLanes();
	drawExpandButton();
	sync();
}

setInterval(drawMarks, 400);
