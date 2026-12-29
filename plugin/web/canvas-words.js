/**
 * A canvas in words. An Excalidraw scene is read as what Claude needs from it: what's on it, what connects to
 * what, what's grouped or framed together, what the person sketched round what, and what changed since Claude
 * last looked. Each thing has a short id (r3, a1, t2) Claude can point at, change or connect to.
 *
 * Pure, with no DOM: the hub reads saved canvases with it, and the canvas page reads the scene it holds.
 */
import { boxPolygon, centerOf, classifyStroke, encloses, holds, isFlat, unionBox } from "./engine.js";

/** The letter an element's id starts with: r3 is a rectangle, a1 an arrow. */
export const PREFIX = {
	rectangle: "r",
	ellipse: "o",
	diamond: "d",
	text: "t",
	arrow: "a",
	line: "l",
	freedraw: "f",
	image: "i",
	frame: "fr",
	magicframe: "fr",
	embeddable: "w",
	iframe: "w",
};

/**
 * What ContextPen keeps on an element, in its customData: its ref, whether Claude made it, and Claude's ink.
 * Canvases saved while the plugin was called Inkwell keep it under that name.
 */
export const penData = (element) => element?.customData?.contextpen ?? element?.customData?.inkwell ?? null;

export const refOf = (element) => penData(element)?.ref ?? null;

/** Text inside a shape or on an arrow belongs to it; everything else gets an id of its own. */
export const needsRef = (element) => !(element.type === "text" && element.containerId);

const REF = /^([a-z]+)(\d+)$/;

/**
 * Ids for elements that have none, and new ones for copies (a duplicate carries its original's). Numbers only
 * grow: `counters` holds the highest given per letter, so an id that went with a deleted element isn't reused.
 * Answers the new ids by element id, and the counters as they now stand. The elements in `skip` (what the person
 * is drawing or dragging) keep an id they hold, but get none now and take no number: theirs comes when they're done.
 */
export const assignRefs = (elements, counters = {}, { skip = new Set() } = {}) => {
	const next = { ...counters };
	for (const element of elements) {
		const match = REF.exec(refOf(element) ?? "");
		if (match) next[match[1]] = Math.max(next[match[1]] ?? 0, Number(match[2]));
	}
	const taken = new Set();
	const given = new Map();
	// The element that had an id first keeps it: the oldest by creation, as a copy is made after its original.
	const ordered = elements.filter((element) => !element.isDeleted && needsRef(element)).sort((a, b) => (a.updated ?? 0) - (b.updated ?? 0));
	const holders = new Map();
	for (const element of ordered) {
		const ref = refOf(element);
		if (ref && !holders.has(ref)) holders.set(ref, element.id);
	}
	for (const element of elements) {
		if (element.isDeleted || !needsRef(element)) continue;
		const ref = refOf(element);
		if (ref && holders.get(ref) === element.id && !taken.has(ref)) {
			taken.add(ref);
			continue;
		}
		if (skip.has(element.id)) continue;
		const prefix = PREFIX[element.type] ?? "x";
		let number = (next[prefix] ?? 0) + 1;
		while (taken.has(`${prefix}${number}`)) number += 1;
		next[prefix] = number;
		const fresh = `${prefix}${number}`;
		taken.add(fresh);
		given.set(element.id, fresh);
	}
	return { given, counters: next };
};

// --- Reading elements --------------------------------------------------------------------------------------------

const round = (value) => Math.round(value);

/** Where an element is, as a box in the canvas's coordinates (lines and strokes by their points). */
export const boxOf = (element) => {
	if (Array.isArray(element.points) && element.points.length) {
		const xs = element.points.map((point) => element.x + point[0]);
		const ys = element.points.map((point) => element.y + point[1]);
		const x = Math.min(...xs);
		const y = Math.min(...ys);
		return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
	}
	return { x: element.x, y: element.y, width: element.width, height: element.height };
};

const pointsOf = (element) => (element.points ?? []).map((point) => ({ x: element.x + point[0], y: element.y + point[1] }));

const hexToHsl = (hex) => {
	const match = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
	if (!match) return null;
	const value = Number.parseInt(match[1], 16);
	const r = ((value >> 16) & 255) / 255;
	const g = ((value >> 8) & 255) / 255;
	const b = (value & 255) / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const light = (max + min) / 2;
	if (max === min) return { hue: 0, saturation: 0, light };
	const delta = max - min;
	const saturation = light > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	const hue = max === r ? ((g - b) / delta + (g < b ? 6 : 0)) * 60 : max === g ? ((b - r) / delta + 2) * 60 : ((r - g) / delta + 4) * 60;
	return { hue, saturation, light };
};

/** A colour in a word or two: "red", "light blue", "gray". Black lines and no fill say nothing. */
export const colorWords = (hex) => {
	if (!hex || hex === "transparent") return null;
	const hsl = hexToHsl(hex);
	if (!hsl) return null;
	if (hsl.saturation < 0.15) {
		if (hsl.light < 0.2) return "black";
		if (hsl.light > 0.9) return "white";
		return hsl.light > 0.7 ? "light gray" : "gray";
	}
	const { hue } = hsl;
	const name =
		hue < 15 || hue >= 345
			? "red"
			: hue < 45
				? "orange"
				: hue < 70
					? "yellow"
					: hue < 170
						? "green"
						: hue < 200
							? "teal"
							: hue < 255
								? "blue"
								: hue < 290
									? "violet"
									: "pink";
	if (hsl.light > 0.78) return `light ${name}`;
	if (hsl.light < 0.3) return `dark ${name}`;
	return name;
};

const flat = (text, max = 160) => {
	const line = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** What the scene holds, indexed: elements by id, their labels, their frames, and a name for each. */
export const indexScene = (scene) => {
	const live = (scene?.elements ?? []).filter((element) => element && !element.isDeleted);
	const byId = new Map(live.map((element) => [element.id, element]));
	const labels = new Map();
	for (const element of live) {
		// The words as written: Excalidraw wraps `text` to fit its shape, mid-word at times.
		if (element.type === "text" && element.containerId && byId.has(element.containerId)) labels.set(element.containerId, element.originalText ?? element.text ?? "");
	}
	const name = (element) => refOf(element) ?? element.id.slice(0, 8);
	return { live, byId, labels, name };
};

const isLinear = (element) => element.type === "arrow" || element.type === "line";
const isShape = (element) => ["rectangle", "ellipse", "diamond"].includes(element.type);
const isClaudeInk = (element) => penData(element)?.by === "claude" && penData(element)?.ink === true;

/** The thing nearest a point, if one is within reach: what an unbound arrow end points at. */
const nearestTo = (index, point, reach = 36, skip = null) => {
	let best = null;
	let bestDistance = reach;
	for (const element of index.live) {
		if (element === skip || isLinear(element) || element.type === "freedraw" || (element.type === "text" && element.containerId)) continue;
		const box = boxOf(element);
		const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width));
		const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height));
		const away = Math.hypot(dx, dy);
		if (away < bestDistance) {
			bestDistance = away;
			best = element;
		}
	}
	return best;
};

/** An element's own words: a shape's label, a text's text, a frame's name. */
const wordsOf = (index, element) => {
	if (element.type === "text") return element.originalText ?? element.text ?? "";
	if (element.type === "frame" || element.type === "magicframe") return element.name ?? "";
	return index.labels.get(element.id) ?? "";
};

const quoted = (text, max = 120) => (text ? ` "${flat(text, max)}"` : "");

const KIND_WORDS = {
	rectangle: "box",
	ellipse: "ellipse",
	diamond: "diamond",
	text: "text",
	image: "image",
	frame: "frame",
	magicframe: "frame",
	embeddable: "embed",
	iframe: "embed",
};

/** A shape's look, when it says something: its colour, a fill, a dashed line. A yellow box with text reads as a note. */
const lookOf = (element) => {
	const fill = element.backgroundColor && element.backgroundColor !== "transparent" ? colorWords(element.backgroundColor) : null;
	const line = colorWords(element.strokeColor);
	const words = [];
	if (fill) words.push(`${fill} fill`);
	if (line && line !== "black" && element.type !== "text") words.push(`${line} line`);
	if (line && line !== "black" && element.type === "text") words.push(line);
	if (element.strokeStyle && element.strokeStyle !== "solid" && element.type !== "text") words.push(element.strokeStyle);
	return words;
};

const isNote = (element) => element.type === "rectangle" && /yellow/.test(colorWords(element.backgroundColor) ?? "");

/** Where in the frame a thing sits, coarsely, for a reader that can't see it. */
const at = (box) => `at (${round(box.x)}, ${round(box.y)}) ${round(box.width)}×${round(box.height)}`;

/** One element in a line of words, with its id, what it says, where it is and what it's in. */
export const elementLine = (index, element) => {
	const box = boxOf(element);
	const kind = isNote(element) ? "note" : (KIND_WORDS[element.type] ?? element.type);
	const words = wordsOf(index, element);
	// A note's yellow and its orange edge are what make it a note: they go without saying.
	const look = lookOf(element).filter((word) => !(kind === "note" && /yellow fill|orange line/.test(word)));
	const frame = element.frameId && index.byId.get(element.frameId) ? ` in ${index.name(index.byId.get(element.frameId))}` : "";
	const link = element.link ? ` → ${flat(element.link, 120)}` : "";
	const size = element.type === "text" && element.fontSize >= 28 ? `, ${round(element.fontSize)}px` : "";
	return `[${index.name(element)}] ${kind}${quoted(words)}${frame} ${at(box)}${size}${look.length ? `, ${look.join(", ")}` : ""}${link}`;
};

/** An arrow or a line by what it joins: bound ends by their shapes, loose ends by what's near, else where. */
export const linkLine = (index, element) => {
	const points = pointsOf(element);
	const end = (binding, point) => {
		const bound = binding?.elementId ? index.byId.get(binding.elementId) : null;
		if (bound) return index.name(bound);
		const near = point ? nearestTo(index, point, 36, element) : null;
		if (near) return `near ${index.name(near)}`;
		return point ? `(${round(point.x)}, ${round(point.y)})` : "?";
	};
	const from = end(element.startBinding, points[0]);
	const to = end(element.endBinding, points.at(-1));
	const heads = element.type === "line" ? "none" : `${element.startArrowhead ? "start" : ""}${element.endArrowhead ? "end" : ""}` || "none";
	const join = heads === "end" ? "→" : heads === "start" ? "←" : heads === "startend" ? "↔" : "—";
	const label = index.labels.get(element.id) ?? "";
	const look = [colorWords(element.strokeColor), element.strokeStyle !== "solid" ? element.strokeStyle : null].filter(
		(word) => word && word !== "black"
	);
	const kind = element.type === "line" ? "line" : "arrow";
	return `[${index.name(element)}] ${kind} ${from} ${join} ${to}${quoted(label)}${look.length ? `, ${look.join(", ")}` : ""}`;
};

/** A freehand stroke by what it does to the things round it: a loop round them, a line under one, a scribble on one. */
export const sketchLine = (index, element) => {
	const points = pointsOf(element);
	const box = boxOf(element);
	const color = colorWords(element.strokeColor);
	const tail = color && color !== "black" ? `, ${color}` : "";
	if (points.length < 2) return `[${index.name(element)}] a dot ${at(box)}${tail}`;
	const shape = classifyStroke(points);
	const others = index.live.filter((other) => other !== element && !isLinear(other) && other.type !== "freedraw" && needsRef(other));
	if (shape === "loop") {
		const inside = others.filter((other) => encloses(points, boxOf(other)));
		const outer = inside.filter((one) => !inside.some((other) => other !== one && other.type.includes("frame") && one.frameId === other.id));
		if (outer.length) return `[${index.name(element)}] loop round ${outer.slice(0, 8).map(index.name).join(", ")}${outer.length > 8 ? ` and ${outer.length - 8} more` : ""}${tail}`;
		return `[${index.name(element)}] loop ${at(box)}${tail}`;
	}
	if (shape === "line" && isFlat(points)) {
		const lineY = (points[0].y + points.at(-1).y) / 2;
		const above = others
			.map((other) => ({ other, box: boxOf(other) }))
			.filter(({ box: b }) => b.y + b.height <= lineY + 8 && b.y + b.height >= lineY - 40 && b.x < box.x + box.width && b.x + b.width > box.x)
			.sort((a, b) => b.box.y + b.box.height - (a.box.y + a.box.height));
		if (above.length) return `[${index.name(element)}] line under ${index.name(above[0].other)}${tail}`;
	}
	if (shape === "line") {
		const from = nearestTo(index, points[0], 40, element);
		const to = nearestTo(index, points.at(-1), 40, element);
		if (from || to) return `[${index.name(element)}] line from ${from ? index.name(from) : `(${round(points[0].x)}, ${round(points[0].y)})`} to ${to ? index.name(to) : `(${round(points.at(-1).x)}, ${round(points.at(-1).y)})`}${tail}`;
	}
	const over = others.filter((other) => {
		const b = boxOf(other);
		return holds({ x: b.x - 8, y: b.y - 8, width: b.width + 16, height: b.height + 16 }, centerOf(box));
	});
	if (over.length) return `[${index.name(element)}] ${shape === "tap" ? "dot" : "scribble"} on ${index.name(over[0])}${tail}`;
	return `[${index.name(element)}] ${shape === "tap" ? "dot" : shape === "line" ? "line" : "scribble"} ${at(box)}${tail}`;
};

/** Things listed as they read: top to bottom in rows, left to right within a row. */
const readingOrder = (elements) => {
	const rows = (element) => Math.round((boxOf(element).y + boxOf(element).height / 2) / 90);
	return [...elements].sort((a, b) => rows(a) - rows(b) || boxOf(a).x - boxOf(b).x);
};

/** Text standing on its own, with what it's written next to. */
const textLine = (index, element) => {
	const box = boxOf(element);
	const near = nearestTo(index, centerOf(box), 60, element);
	const line = elementLine(index, element);
	return near && !(near.type === "text") ? `${line}, next to ${index.name(near)}` : line;
};

/**
 * The whole canvas in words: frames and what they hold, shapes and notes, text, connections, sketches, images,
 * and Claude's own ink. `view` is what the person is looking at and has selected.
 */
export const describeCanvas = (scene, { title = "Canvas", view = null, max = 400 } = {}) => {
	const index = indexScene(scene);
	const { live } = index;
	const ink = live.filter(isClaudeInk);
	const content = live.filter((element) => !isClaudeInk(element) && needsRef(element));
	const lines = [];
	if (content.length === 0 && ink.length === 0) {
		lines.push(`Canvas "${flat(title, 80)}" is empty.`);
	} else {
		const span = unionBox(content.length ? content.map(boxOf) : ink.map(boxOf));
		lines.push(
			`Canvas "${flat(title, 80)}": ${content.length} thing${content.length === 1 ? "" : "s"}, spanning x ${round(span.x)}–${round(span.x + span.width)}, y ${round(span.y)}–${round(span.y + span.height)}. Coordinates grow right and down.`
		);
	}
	if (view?.width) {
		lines.push(
			`The person is looking at x ${round(view.x)}–${round(view.x + view.width)}, y ${round(view.y)}–${round(view.y + view.height)}${view.zoom && Math.abs(view.zoom - 1) > 0.05 ? ` at ${round(view.zoom * 100)}%` : ""}.`
		);
	}
	const selected = (view?.selected ?? []).map((id) => index.byId.get(id)).filter((element) => element && needsRef(element));
	if (selected.length) lines.push(`Selected: ${selected.map((element) => `${index.name(element)}${quoted(wordsOf(index, element), 40)}`).join(", ")}.`);

	const frames = content.filter((element) => element.type === "frame" || element.type === "magicframe");
	const shapes = readingOrder(content.filter((element) => isShape(element) || element.type === "embeddable" || element.type === "iframe"));
	const texts = readingOrder(content.filter((element) => element.type === "text"));
	const links = content.filter(isLinear);
	const sketches = content.filter((element) => element.type === "freedraw");
	const images = content.filter((element) => element.type === "image");
	let budget = max;
	const section = (heading, items, line) => {
		if (!items.length) return;
		lines.push(`${heading}:`);
		const shown = items.slice(0, budget);
		for (const item of shown) lines.push(`- ${line(item)}`);
		if (items.length > shown.length) lines.push(`- and ${items.length - shown.length} more`);
		// What's left for the sections after this one, never less than none: their counts stay their own.
		budget = Math.max(0, budget - shown.length);
	};
	section("Frames", frames, (frame) => {
		const held = content.filter((element) => element.frameId === frame.id);
		return `${elementLine(index, frame)}${held.length ? `, holds ${held.slice(0, 12).map(index.name).join(", ")}${held.length > 12 ? ` and ${held.length - 12} more` : ""}` : ", empty"}`;
	});
	section("Shapes and notes", shapes, (element) => elementLine(index, element));
	section("Text", texts, (element) => textLine(index, element));
	section("Connections", links, (element) => linkLine(index, element));
	if (sketches.length > 24) {
		const box = unionBox(sketches.map(boxOf));
		lines.push(
			`Sketches: ${sketches.length} freehand strokes ${at(box)}: a drawing, which words can't carry. Ask for the picture (outline with picture) to see it.`
		);
	} else section("Sketches", sketches, (element) => sketchLine(index, element));
	section("Images", images, (element) => elementLine(index, element));
	const groups = new Map();
	for (const element of content) {
		const outer = element.groupIds?.at(-1);
		if (!outer) continue;
		if (!groups.has(outer)) groups.set(outer, []);
		groups.get(outer).push(element);
	}
	const grouped = [...groups.values()].filter((members) => members.length > 1);
	if (grouped.length) {
		lines.push("Grouped together:");
		for (const members of grouped.slice(0, 20)) lines.push(`- ${members.slice(0, 12).map(index.name).join(", ")}`);
	}
	if (ink.length) {
		lines.push("Your ink (Claude's marks on the canvas):");
		for (const element of ink.filter((one) => !penData(one)?.part)) {
			const said = penData(element);
			lines.push(`- [${index.name(element)}] ${said.reading ?? sketchLine(index, element).replace(/^\[[^\]]+\] /, "")}${said.label ? ` "${flat(said.label, 80)}"` : ""}`);
		}
	}
	return lines.join("\n");
};

// --- What changed --------------------------------------------------------------------------------------------------

/** The scene as a diff needs it: per element, its id, what it says, where it is and what it joins. */
export const snapshotOf = (scene) => {
	const index = indexScene(scene);
	const snap = {};
	for (const element of index.live) {
		if (!needsRef(element)) continue;
		const box = boxOf(element);
		snap[element.id] = {
			ref: refOf(element),
			type: element.type,
			text: flat(wordsOf(index, element), 300),
			x: round(box.x),
			y: round(box.y),
			w: round(box.width),
			h: round(box.height),
			from: element.startBinding?.elementId ?? null,
			to: element.endBinding?.elementId ?? null,
			frame: element.frameId ?? null,
			color: element.strokeColor ?? null,
			fill: element.backgroundColor ?? null,
			v: element.version ?? 0,
			by: isClaudeInk(element) ? "claude" : null,
		};
	}
	return snap;
};

const direction = (dx, dy) => {
	const parts = [];
	if (Math.abs(dx) > 8) parts.push(`${dx > 0 ? "right" : "left"} ${Math.abs(dx)}`);
	if (Math.abs(dy) > 8) parts.push(`${dy > 0 ? "down" : "up"} ${Math.abs(dy)}`);
	return parts.join(" and ");
};

/** The first thing listed with each ref in a snapshot, by ref: the one that has it, where two hold one. */
const holdersIn = (snap) => {
	const holders = new Map();
	for (const [id, entry] of Object.entries(snap)) if (entry.ref && !holders.has(entry.ref)) holders.set(entry.ref, id);
	return holders;
};

/** What a snapshot calls each thing: its ref, else (no ref, or one another thing has) its element id. */
const namesIn = (snap) => {
	const holders = holdersIn(snap);
	return new Map(Object.entries(snap).map(([id, entry]) => [id, entry.ref && holders.get(entry.ref) === id ? `ref:${entry.ref}` : `id:${id}`]));
};

/**
 * Which thing of `before` each thing of `after` is, as `after`'s element id to `before`'s: the one with its element
 * id, except where its ref went to a thing that's new since. Alt-dragging a thing leaves a copy in its place, with
 * its ref and a new element id, and moves the thing itself on, which then gets a new ref: the copy left in place
 * is the thing as it was, and the one that moved is the new one, as the person sees it. A thing that has just been
 * given its ref (drawn a moment ago, or in a file made elsewhere) is still the thing it was, and a thing Claude
 * added by the name of one the person removed is its own, not the one removed. Where two things hold one ref (a
 * file saved before the moved one got its own), the first listed has it.
 */
const pairUp = (before, after) => {
	const had = holdersIn(before);
	const has = holdersIn(after);
	const pairs = new Map();
	const paired = new Set();
	for (const [ref, was] of had) {
		const id = has.get(ref);
		if (id === undefined || id === was || Object.hasOwn(before, id)) continue;
		pairs.set(id, was);
		paired.add(was);
	}
	for (const id of Object.keys(after)) {
		if (pairs.has(id) || !Object.hasOwn(before, id) || paired.has(id)) continue;
		pairs.set(id, id);
		paired.add(id);
	}
	return pairs;
};

/**
 * What the person changed between two snapshots, in words: added, changed (its words, where it is, its size,
 * what it joins, its frame, its colour) and removed. Things are matched as pairUp says, and so are the things an
 * arrow joins and the frame a thing is in. `changes` holds each change as the thing (`who`) and what happened to
 * it (`what`), and `changed` the two as one line. `skip` names elements Claude changed, by the version Claude left
 * them at: those aren't the person's changes.
 */
export const diffCanvas = (before = {}, after = {}, { skip = {} } = {}) => {
	const earlier = namesIn(before);
	const later = namesIn(after);
	const pairs = pairUp(before, after);
	/** Each thing of `before` by the thing of `after` it is: one that isn't here was removed. */
	const became = new Map([...pairs].map(([id, was]) => [was, id]));
	/**
	 * Whether what was joined or held (a `before` id) is what is now (an `after` id): the thing it became, or, for
	 * one that went or was never a thing of its own (a binding to something deleted), the same id; or none both times.
	 */
	const same = (was, is) => (became.get(was) ?? was ?? null) === (is ?? null);
	const nameOfKey = (key) => (key.startsWith("ref:") ? key.slice(4) : key.slice(3, 11));
	/** What an element is called in a snapshot (its names), else in the one before. */
	const called = (id, names) => nameOfKey(names.get(id) ?? earlier.get(id) ?? `id:${id}`);
	const describe = (id, snap, names) => {
		const note = snap.type === "rectangle" && /yellow/.test(colorWords(snap.fill) ?? "");
		const kind = note ? "note" : snap.type === "arrow" || snap.type === "line" ? snap.type : (KIND_WORDS[snap.type] ?? (snap.type === "freedraw" ? "sketch" : snap.type));
		if (snap.type === "arrow" || snap.type === "line") {
			return `${called(id, names)} ${kind} ${snap.from ? called(snap.from, names) : "?"} → ${snap.to ? called(snap.to, names) : "?"}${snap.text ? ` "${flat(snap.text, 60)}"` : ""}`;
		}
		return `${called(id, names)} ${kind}${snap.text ? ` "${flat(snap.text, 60)}"` : ""}`;
	};
	const added = [];
	const changes = [];
	const removed = [];
	for (const [id, now] of Object.entries(after)) {
		if (skip[id] !== undefined && skip[id] === now.v) continue;
		if (now.by === "claude") continue;
		const was = pairs.has(id) ? before[pairs.get(id)] : null;
		if (!was) {
			added.push(describe(id, now, later));
			continue;
		}
		const what = [];
		if (was.text !== now.text) what.push(was.text ? `"${flat(was.text, 50)}" → "${flat(now.text, 50)}"` : `now says "${flat(now.text, 60)}"`);
		const moved = direction(now.x - was.x, now.y - was.y);
		const resized = Math.abs(now.w - was.w) > 8 || Math.abs(now.h - was.h) > 8;
		if (now.type === "arrow" || now.type === "line") {
			const rejoined = !same(was.from, now.from) || !same(was.to, now.to);
			if (rejoined) what.push(`now ${now.from ? called(now.from, later) : "?"} → ${now.to ? called(now.to, later) : "?"}`);
			else if (moved || resized) what.push("redrawn");
		} else {
			if (moved) what.push(`moved ${moved}`);
			if (resized) what.push(`resized to ${now.w}×${now.h}`);
		}
		if (!same(was.frame, now.frame)) what.push(now.frame ? `into ${called(now.frame, later)}` : "out of its frame");
		if (was.fill !== now.fill || was.color !== now.color) {
			const color = colorWords(now.fill !== "transparent" ? now.fill : now.color);
			what.push(color ? `now ${color}` : "recoloured");
		}
		if (what.length) changes.push({ who: describe(id, now, later), what: what.join(", ") });
	}
	for (const [id, was] of Object.entries(before)) {
		if (became.has(id) || was.by === "claude" || skip[id] === -1) continue;
		removed.push(describe(id, was, earlier));
	}
	const changed = changes.map(({ who, what }) => `${who}: ${what}`);
	return { added, changed, changes, removed, empty: added.length + changes.length + removed.length === 0 };
};

/** A diff as a short line, for the band above the prompt and a mark's reading. */
export const diffSummary = (diff) => {
	const parts = [];
	const list = (items, verb) => {
		if (!items.length) return;
		parts.push(`${verb} ${items.slice(0, 2).join(", ")}${items.length > 2 ? ` and ${items.length - 2} more` : ""}`);
	};
	list(diff.added, "added");
	// The things that changed by name, as their words may hold a colon of their own.
	list(diff.changes?.map((change) => change.who) ?? diff.changed, "changed");
	list(diff.removed, "removed");
	return parts.join("; ");
};
