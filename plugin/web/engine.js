/**
 * The mark engine: what a stroke is by its shape, what it covers, and the ink Claude draws with, by hand.
 * Pure functions shared by the page kit, the canvas, the media viewer and the tests.
 */

// --- Geometry ---------------------------------------------------------------------------------------------------

export const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

/** The box a stroke spans. */
export const strokeBox = (points) => {
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const { x, y } of points) {
		left = Math.min(left, x);
		right = Math.max(right, x);
		top = Math.min(top, y);
		bottom = Math.max(bottom, y);
	}
	if (left === Infinity) return { x: 0, y: 0, width: 0, height: 0 };
	return { x: left, y: top, width: right - left, height: bottom - top };
};

export const centerOf = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

export const holds = (box, point) => point.x >= box.x && point.y >= box.y && point.x <= box.x + box.width && point.y <= box.y + box.height;

/** How much of `a` lies inside `b`, from 0 to 1. */
export const overlapShare = (a, b) => {
	const across = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
	const down = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
	return (across * down) / Math.max(1, a.width * a.height);
};

/** A box as the polygon of its corners, so a dragged box and a drawn loop select the same way. */
export const boxPolygon = ({ x, y, width, height }) => [
	{ x, y },
	{ x: x + width, y },
	{ x: x + width, y: y + height },
	{ x, y: y + height },
];

/** The box round several boxes. */
export const unionBox = (boxes) => strokeBox(boxes.flatMap((box) => [box, { x: box.x + box.width, y: box.y + box.height }]));

const pathLength = (points) => {
	let total = 0;
	for (let index = 1; index < points.length; index += 1) total += distance(points[index - 1], points[index]);
	return total;
};

/** Twice the area a path goes round, closed from its end back to its start, signed by its direction (the shoelace). */
const twiceArea = (points) => {
	let total = 0;
	for (let index = 0; index < points.length; index += 1) {
		const a = points[index];
		const b = points[(index + 1) % points.length];
		total += a.x * b.y - b.x * a.y;
	}
	return total;
};

// --- What a stroke is --------------------------------------------------------------------------------------------

/**
 * A stroke by its shape:
 * - a tap hardly goes anywhere;
 * - a loop comes back near where it began, after going a long way round something;
 * - a line goes more or less straight from its start to its end;
 * - anything else is a scribble.
 */
export const classifyStroke = (points) => {
	if (points.length < 2) return "tap";
	const box = strokeBox(points);
	const diagonal = Math.hypot(box.width, box.height);
	if (diagonal < 10) return "tap";
	const travelled = pathLength(points);
	const gap = distance(points[0], points[points.length - 1]);
	const comesBack = gap <= Math.max(34, diagonal * 0.33);
	// How wide what it goes round is, on average: a scratch-out back and forth over words ends where it began too,
	// but between its passes are slivers a few pixels across, where a loop round the thinnest line is wider. A small
	// loop round an icon or a dot is narrower than that, but round: wide for its size, as no scratch-out is.
	const meanWidth = Math.abs(twiceArea(points)) / travelled;
	if (comesBack && travelled >= diagonal * 1.75 && meanWidth >= Math.min(10, diagonal * 0.2)) return "loop";
	if (gap >= travelled * 0.85) return "line";
	return "scribble";
};

/** Whether a line runs across, within 20° of level, rather than up or down: an underline, not a pointer. */
export const isFlat = (points) => {
	const first = points[0];
	const last = points[points.length - 1];
	if (!first || !last) return false;
	const across = Math.abs(last.x - first.x);
	const down = Math.abs(last.y - first.y);
	return down <= Math.max(22, across * Math.tan(Math.PI / 9));
};

/**
 * Whether a point is inside a drawn outline, by its winding number: how many times the outline goes round it.
 * A loop that runs on past its start still holds what it goes round.
 */
export const insidePolygon = (point, polygon) => {
	let winding = 0;
	for (let index = 0; index < polygon.length; index += 1) {
		const a = polygon[index];
		const b = polygon[(index + 1) % polygon.length];
		const side = (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y);
		if (a.y <= point.y) {
			if (b.y > point.y && side > 0) winding += 1;
		} else if (b.y <= point.y && side < 0) winding -= 1;
	}
	return winding !== 0;
};

/**
 * Whether a loop goes round a box: its middle inside, and all but one of a 3 × 3 grid of points spread over the
 * box, so a hand that clips a corner of a wide button still counts as round it.
 */
export const encloses = (polygon, box) => {
	if (!insidePolygon(centerOf(box), polygon)) return false;
	let inside = 0;
	for (const fx of [0.25, 0.5, 0.75]) {
		for (const fy of [0.25, 0.5, 0.75]) {
			if (insidePolygon({ x: box.x + box.width * fx, y: box.y + box.height * fy }, polygon)) inside += 1;
		}
	}
	return inside >= 8;
};

/** How a mark reads: "circled", "underlined", "pointed at". */
export const markVerb = (shape, points) => {
	if (shape === "tap") return "tapped";
	if (shape === "loop") return "circled";
	if (shape === "line") return isFlat(points) ? "underlined" : "pointed at";
	return "scribbled over";
};

/** Fewer points along the same line (Ramer–Douglas–Peucker, worked through a stack), so a stored stroke stays small. */
export const simplify = (points, tolerance = 1.2) => {
	if (points.length < 3) return points;
	const offLine = (point, a, b) => {
		const span = distance(a, b);
		if (span === 0) return distance(point, a);
		return Math.abs((b.y - a.y) * point.x - (b.x - a.x) * point.y + b.x * a.y - b.y * a.x) / span;
	};
	const kept = new Uint8Array(points.length);
	kept[0] = 1;
	kept[points.length - 1] = 1;
	const stack = [[0, points.length - 1]];
	while (stack.length) {
		const [first, last] = stack.pop();
		let farthest = -1;
		let most = tolerance;
		for (let index = first + 1; index < last; index += 1) {
			const away = offLine(points[index], points[first], points[last]);
			if (away > most) {
				most = away;
				farthest = index;
			}
		}
		if (farthest < 0) continue;
		kept[farthest] = 1;
		stack.push([first, farthest], [farthest, last]);
	}
	return points.filter((_, index) => kept[index]);
};

// --- Wobble: the same mark drawn the same way each time ---------------------------------------------------------

/** A seeded random number generator (xorshift32, public domain): the same seed, the same wobble. */
export const random = (seed) => {
	let state = (seed ^ 0x9e3779b9) >>> 0 || 0x2545f491;
	return () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state / 4_294_967_296;
	};
};

/** A short, steady number for some words (FNV-1a): the same target and kind draw the same line. */
export const seedOf = (words) => {
	let hash = 0x811c9dc5;
	for (const char of String(words)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
	return hash >>> 0;
};

const tenth = (value) => Math.round(value * 10) / 10;

/** Points joined smoothly: each point bends the line, which passes halfway between neighbours. */
export const smoothPath = (points) => {
	if (points.length === 0) return "";
	const [first] = points;
	if (points.length === 1) return `M ${tenth(first.x)} ${tenth(first.y)} l 0.1 0`;
	let d = `M ${tenth(first.x)} ${tenth(first.y)}`;
	for (let index = 1; index < points.length - 1; index += 1) {
		const here = points[index];
		const after = points[index + 1];
		d += ` Q ${tenth(here.x)} ${tenth(here.y)} ${tenth((here.x + after.x) / 2)} ${tenth((here.y + after.y) / 2)}`;
	}
	const last = points[points.length - 1];
	return `${d} L ${tenth(last.x)} ${tenth(last.y)}`;
};

// --- Ink drawn by hand ----------------------------------------------------------------------------------------------

/**
 * A mark as pieces, one per pen-down, each a few control points: a curve the pen sweeps through, or straight
 * strokes with corners (an arrowhead, a tick). The kit turns each into ink of weight; `d` is the plain line.
 */
const curve = (points) => ({ points, curve: true });
const straight = (points) => ({ points, curve: false });
const straightPath = (points) => points.map((point, index) => `${index ? "L" : "M"} ${tenth(point.x)} ${tenth(point.y)}`).join(" ");
const shape = (pieces, { pen = "pencil", size, opacity = 1 } = {}) => ({
	pieces,
	pen,
	size,
	opacity,
	width: 3,
	d: pieces.map((piece) => (piece.curve ? smoothPath(piece.points) : straightPath(piece.points))).join(" "),
});

/** A point along a cubic Bézier. */
const bezier = (a, b, c, d, t) => {
	const u = 1 - t;
	return {
		x: u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
		y: u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y,
	};
};

/**
 * A stroke from one point to another as a hand pulls it: it sags a little to one side, the way a wrist swings,
 * with a slight shake along it. `shake` is how far it strays, in pixels.
 */
const pull = (from, to, next, shake) => {
	const length = distance(from, to) || 1;
	const across = { x: -(to.y - from.y) / length, y: (to.x - from.x) / length };
	const sway = (next() - 0.5) * shake * 2.2;
	const lean = (next() - 0.5) * shake;
	const c1 = { x: from.x + (to.x - from.x) / 3 + across.x * (sway + lean), y: from.y + (to.y - from.y) / 3 + across.y * (sway + lean) };
	const c2 = { x: from.x + ((to.x - from.x) * 2) / 3 + across.x * (sway - lean), y: from.y + ((to.y - from.y) * 2) / 3 + across.y * (sway - lean) };
	const samples = 6;
	return Array.from({ length: samples + 1 }, (_, index) => {
		const point = bezier(from, c1, c2, to, index / samples);
		if (index === 0 || index === samples) return point;
		const tremor = (next() - 0.5) * shake * 0.35;
		return { x: point.x + across.x * tremor, y: point.y + across.y * tremor };
	});
};

/** An arrowhead at `tip`, pointing along the line from `from`: one wing, the tip, the other wing. */
const arrowhead = (from, tip, size = 14) => {
	const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
	const wing = (turn) => ({ x: tip.x + Math.cos(angle + Math.PI - turn) * size, y: tip.y + Math.sin(angle + Math.PI - turn) * size });
	return [wing(0.48), tip, wing(-0.48)];
};

/**
 * A loop round a box, as a hand draws one: it sets off from the upper left, goes round once with an uneven pull,
 * and carries on past where it began, a little wider by then. Never a geometric ellipse; kept inside the bounds.
 */
const loop = (box, bounds, next) => {
	const margin = 9 + Math.min(box.width, box.height) * 0.1;
	const center = centerOf(box);
	const roomLeft = center.x - bounds.x - 4;
	const roomRight = bounds.x + bounds.width - center.x - 4;
	const rx = Math.max(12, Math.min(box.width / 2 + margin, roomLeft / 1.08, roomRight / 1.08));
	const ry = box.height / 2 + margin;
	const begin = Math.PI * (1.15 + next() * 0.12);
	const turn = Math.PI * 2 * (1.07 + next() * 0.08);
	const wobbleA = next() * Math.PI * 2;
	const wobbleB = next() * Math.PI * 2;
	const tilt = (next() - 0.5) * 0.08;
	const count = 32;
	const points = [];
	for (let index = 0; index <= count; index += 1) {
		const t = index / count;
		const angle = begin + turn * t;
		const pulse = 1 + 0.03 * Math.sin(2 * angle + wobbleA) + 0.02 * Math.sin(3 * angle + wobbleB) + 0.06 * t;
		const x = Math.cos(angle) * rx * pulse;
		const y = Math.sin(angle) * ry * pulse;
		points.push({ x: center.x + x - y * tilt, y: center.y + y + x * tilt });
	}
	return shape([curve(points)]);
};

/** A line under a box, from a little before it to a little after, as a pen underlines a word. */
const underline = (box, next) => {
	const y = box.y + box.height + 4;
	const drift = (next() - 0.5) * 4;
	return curve(pull({ x: box.x - 5, y: y + drift / 2 }, { x: box.x + box.width + 7, y: y - drift / 2 }, next, 2.2));
};

/** A box drawn round a box: four strokes, each started a little short of its corner and run on past the next. */
const rectangle = (box, next, pad = 6) => {
	const left = box.x - pad;
	const right = box.x + box.width + pad;
	const top = box.y - pad;
	const bottom = box.y + box.height + pad;
	const runOn = () => 4 + next() * 5;
	const corners = [
		{ x: left, y: top },
		{ x: right, y: top },
		{ x: right, y: bottom },
		{ x: left, y: bottom },
	];
	const sides = corners.map((corner, index) => {
		const end = corners[(index + 1) % 4];
		const length = distance(corner, end) || 1;
		const along = { x: (end.x - corner.x) / length, y: (end.y - corner.y) / length };
		const start = { x: corner.x - along.x * runOn(), y: corner.y - along.y * runOn() };
		const finish = { x: end.x + along.x * runOn(), y: end.y + along.y * runOn() };
		return curve(pull(start, finish, next, 2.6));
	});
	return shape(sides);
};

/** A marker's broad stroke along a line of words, as a highlighter goes over it. */
const highlight = (box, next) => {
	const y = box.y + box.height / 2;
	return curve(pull({ x: box.x - 3, y: y + 0.5 }, { x: box.x + box.width + 3, y: y - 0.5 }, next, 1.2));
};

/** The point on a box's edge facing another point, a gap outside it. */
const edgeFacing = (box, toward, gap = 8) => {
	const center = centerOf(box);
	const dx = toward.x - center.x;
	const dy = toward.y - center.y;
	const reach = Math.max(Math.abs(dx) / (box.width / 2 + gap), Math.abs(dy) / (box.height / 2 + gap), 1e-6);
	const scale = Math.min(1, 1 / reach);
	return { x: center.x + dx * scale, y: center.y + dy * scale };
};

/** A curving shaft between two points, bowed to one side by `bend`, with an arrowhead at the end. */
const shaftTo = (start, tip, bend, next, headSize = 14) => {
	const length = distance(start, tip) || 1;
	const across = { x: -(tip.y - start.y) / length, y: (tip.x - start.x) / length };
	const c1 = { x: start.x + (tip.x - start.x) * 0.3 + across.x * bend, y: start.y + (tip.y - start.y) * 0.3 + across.y * bend };
	const c2 = { x: start.x + (tip.x - start.x) * 0.72 + across.x * bend * 0.8, y: start.y + (tip.y - start.y) * 0.72 + across.y * bend * 0.8 };
	const samples = 9;
	const points = Array.from({ length: samples + 1 }, (_, index) => {
		const point = bezier(start, c1, c2, tip, index / samples);
		if (index === 0 || index === samples) return point;
		const tremor = (next() - 0.5) * 2;
		return { x: point.x + across.x * tremor, y: point.y + across.y * tremor };
	});
	return shape([curve(points), straight(arrowhead(points[points.length - 2], tip, headSize))]);
};

/**
 * An arrow from open space beside a box to its edge: what this is about. It comes in from the right or the left where
 * there's room for one, else from below or above, and at a box that fills the view, from just inside its top left.
 * Both its ends stay in the bounds.
 */
const pointAt = (box, bounds, next) => {
	const right = bounds.x + bounds.width;
	const bottom = bounds.y + bounds.height;
	const room = { left: box.x - bounds.x, right: right - (box.x + box.width), above: box.y - bounds.y, below: bottom - (box.y + box.height) };
	// Where the box shows: one wider or taller than the view is pointed at in view.
	const shownLeft = Math.max(box.x, bounds.x);
	const shownTop = Math.max(box.y, bounds.y);
	const shownWidth = Math.max(0, Math.min(box.x + box.width, right) - shownLeft);
	const shownHeight = Math.max(0, Math.min(box.y + box.height, bottom) - shownTop);
	let tip;
	let start;
	if (room.right >= 100 || room.left >= 100) {
		const fromRight = room.right >= 100;
		tip = { x: fromRight ? box.x + box.width + 8 : box.x - 8, y: shownTop + shownHeight / 2 };
		const fromBelow = tip.y < bounds.y + bounds.height / 2;
		start = { x: tip.x + (fromRight ? 80 : -80), y: tip.y + (fromBelow ? 54 : -54) };
	} else if (Math.max(room.above, room.below) >= 60) {
		const fromBelow = room.below >= room.above;
		tip = { x: shownLeft + Math.min(shownWidth * 0.25, 80), y: fromBelow ? box.y + box.height + 8 : box.y - 8 };
		start = { x: tip.x + 60, y: tip.y + (fromBelow ? 70 : -70) };
	} else {
		start = { x: shownLeft + 12, y: shownTop + 12 };
		tip = { x: start.x + 64, y: start.y + 50 };
	}
	const inBounds = (point) => ({
		x: Math.min(Math.max(point.x, bounds.x + 8), right - 8),
		y: Math.min(Math.max(point.y, bounds.y + 8), bottom - 8),
	});
	return shaftTo(inBounds(start), inBounds(tip), (next() - 0.5) * 24, next);
};

/** An arrow from one box to another, bowed like a hand draws it: this, to there. */
export const arrowBetween = (from, to, seed) => {
	const next = random(seed);
	const start = edgeFacing(from, centerOf(to));
	const tip = edgeFacing(to, centerOf(from), 6);
	const bend = Math.min(56, distance(start, tip) * 0.16) * (next() < 0.5 ? -1 : 1);
	return shaftTo(start, tip, bend, next);
};

/** An arrow along two points someone dragged, its head at the end. */
export const arrowAlong = (from, to, seed) => {
	const next = random(seed);
	const shaft = pull(from, to, next, 3.5);
	return shape([curve(shaft), straight(arrowhead(shaft[shaft.length - 2], to, 13))]);
};

/** Where a tick or a cross goes: just past a box's right edge, or over its end when there's no room. */
const pastRight = (box, bounds, size) => ({
	x: Math.min(box.x + box.width + size, bounds.x + bounds.width - size * 0.75),
	y: box.y + box.height / 2,
});

const tick = (box, bounds, next) => {
	const size = Math.min(Math.max(box.height * 0.8, 18), 30);
	const at = pastRight(box, bounds, size);
	const dip = (next() - 0.5) * 3;
	return shape([
		straight([
			{ x: at.x - size * 0.48, y: at.y - size * 0.04 },
			{ x: at.x - size * 0.12, y: at.y + size * 0.4 + dip },
			{ x: at.x + size * 0.52, y: at.y - size * 0.52 },
		]),
	]);
};

const crossOut = (box, bounds, next) => {
	const size = Math.min(Math.max(box.height * 0.7, 16), 26);
	const at = pastRight(box, bounds, size);
	const half = size / 2;
	return shape([
		curve(pull({ x: at.x - half, y: at.y - half }, { x: at.x + half, y: at.y + half }, next, 1.8)),
		curve(pull({ x: at.x + half, y: at.y - half }, { x: at.x - half, y: at.y + half }, next, 1.8)),
	]);
};

/** A bracket over a stretch of a timeline: down at each end, along the top, the way an editor marks a cut. */
const bracket = (box, next) => {
	const top = box.y - 7;
	const bottom = box.y + box.height + 3;
	const left = box.x;
	const right = box.x + box.width;
	return shape([
		curve(pull({ x: left, y: bottom }, { x: left + 1, y: top }, next, 1.2)),
		curve(pull({ x: left - 2, y: top }, { x: right + 2, y: top - 1 }, next, 2)),
		curve(pull({ x: right, y: top - 1 }, { x: right - 1, y: bottom }, next, 1.2)),
	]);
};

/** The kinds of ink, Claude's and the kit's alike. */
export const INK_KINDS = ["circle", "underline", "box", "highlight", "arrow", "check", "cross", "range"];

/**
 * A mark on a box, drawn by hand, within the bounds (the view, in the same coordinates). `lines`, when given,
 * are the boxes of each line a quote runs over: an underline or a highlight follows each of them.
 */
export const inkStroke = (kind, box, bounds, seed, lines = null) => {
	const next = random(seed);
	const rows = lines && lines.length ? lines : [box];
	switch (kind) {
		case "underline":
			return shape(rows.map((row) => underline(row, next)));
		case "box":
			return rectangle(box, next);
		case "highlight":
			return shape(
				rows.map((row) => highlight(row, next)),
				{ pen: "highlighter", size: Math.min(Math.max(rows[0].height * 0.9, 12), 40), opacity: 0.32 }
			);
		case "arrow":
			return pointAt(box, bounds, next);
		case "check":
			return tick(box, bounds, next);
		case "cross":
			return crossOut(box, bounds, next);
		case "range":
			return bracket(box, next);
		default:
			return loop(box, bounds, next);
	}
};

/** The path's pieces, one per pen-down: a box is four, an arrow its shaft then its head. */
export const subpaths = (d) =>
	d
		.split(/(?=M)/)
		.map((piece) => piece.trim())
		.filter(Boolean);

// --- Ink with weight -----------------------------------------------------------------------------------------------
//
// A stroke drawn as a filled outline whose width follows the pen: thinner where it moves fast, tapered where it
// lands and lifts, smoothed as it goes. A port of perfect-freehand by Steve Ruiz (MIT), the outline tldraw and
// Excalidraw draw with.

/** The pens: the person's marker, Claude's pencil, and a highlighter. Sizes are the stroke's width in pixels. */
export const PENS = {
	marker: { size: 5.4, thinning: 0.5, smoothing: 0.5, streamline: 0.42, taperStart: 3, taperEnd: 16 },
	pencil: { size: 4.4, thinning: 0.58, smoothing: 0.5, streamline: 0.3, taperStart: 12, taperEnd: 22 },
	highlighter: { size: 18, thinning: 0, smoothing: 0.5, streamline: 0.4, taperStart: 0, taperEnd: 0 },
};

/** Points through control points, every few pixels along a Catmull–Rom curve. */
export const spline = (points, step = 3) => {
	if (points.length < 3) return densify(points, step);
	const out = [{ ...points[0] }];
	for (let index = 0; index < points.length - 1; index += 1) {
		const p0 = points[index - 1] ?? points[index];
		const p1 = points[index];
		const p2 = points[index + 1];
		const p3 = points[index + 2] ?? p2;
		const count = Math.max(2, Math.ceil(distance(p1, p2) / step));
		for (let sample = 1; sample <= count; sample += 1) {
			const t = sample / count;
			const t2 = t * t;
			const t3 = t2 * t;
			const along = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
			out.push({ x: along(p0.x, p1.x, p2.x, p3.x), y: along(p0.y, p1.y, p2.y, p3.y) });
		}
	}
	return out;
};

/** Points along straight segments, every few pixels: an arrowhead or a tick keeps its corners. */
export const densify = (points, step = 3) => {
	if (points.length < 2) return points.map((point) => ({ ...point }));
	const out = [{ ...points[0] }];
	for (let index = 1; index < points.length; index += 1) {
		const from = points[index - 1];
		const to = points[index];
		const count = Math.max(1, Math.ceil(distance(from, to) / step));
		for (let sample = 1; sample <= count; sample += 1) {
			const t = sample / count;
			out.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
		}
	}
	return out;
};

/** The first part of a line, `fraction` of its length, ending exactly there: what a pen has drawn so far. */
export const partialLine = (points, fraction) => {
	if (fraction >= 1 || points.length < 2) return points;
	const lengths = [0];
	for (let index = 1; index < points.length; index += 1) lengths.push(lengths[index - 1] + distance(points[index - 1], points[index]));
	const wanted = lengths.at(-1) * Math.max(0, fraction);
	let index = 1;
	while (index < points.length - 1 && lengths[index] < wanted) index += 1;
	const before = lengths[index - 1];
	const span = lengths[index] - before || 1;
	const t = Math.min(1, Math.max(0, (wanted - before) / span));
	const from = points[index - 1];
	const to = points[index];
	return [...points.slice(0, index), { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, pressure: to.pressure }];
};

const RATE_OF_PRESSURE_CHANGE = 0.275;
const FIXED_PI = Math.PI + 0.0001;
const vAdd = (a, b) => [a[0] + b[0], a[1] + b[1]];
const vSub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const vMul = (a, n) => [a[0] * n, a[1] * n];
const vPer = (a) => [a[1], -a[0]];
const vNeg = (a) => [-a[0], -a[1]];
const vDpr = (a, b) => a[0] * b[0] + a[1] * b[1];
const vLen = (a) => Math.hypot(a[0], a[1]);
const vDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const vDist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
const vUni = (a) => {
	const length = vLen(a);
	return length === 0 ? [0, 0] : [a[0] / length, a[1] / length];
};
const vLrp = (a, b, t) => vAdd(a, vMul(vSub(b, a), t));
const vPrj = (a, b, c) => vAdd(a, vMul(b, c));
const vRotAround = (a, c, r) => {
	const sin = Math.sin(r);
	const cos = Math.cos(r);
	const px = a[0] - c[0];
	const py = a[1] - c[1];
	return [px * cos - py * sin + c[0], px * sin + py * cos + c[1]];
};
const radiusOf = (size, thinning, pressure) => size * (0.5 - thinning * (0.5 - pressure));

/** The input as the outline reads it: streamlined towards each new point, with its distance and direction. */
const strokePoints = (input, { size, streamline, last }) => {
	if (input.length === 0) return [];
	let points = input.map((point) => [point.x, point.y, point.pressure ?? 0.5]);
	const t = 0.15 + (1 - streamline) * 0.85;
	if (points.length === 2) {
		const [a, b] = points;
		points = [a, ...[0.2, 0.4, 0.6, 0.8].map((step) => [...vLrp(a, b, step), b[2]]), b];
	}
	if (points.length === 1) points = [...points, [points[0][0] + 1, points[0][1] + 1, points[0][2]]];
	const out = [{ point: [points[0][0], points[0][1]], pressure: points[0][2], vector: [1, 1], distance: 0, runningLength: 0 }];
	let reachedMinimum = false;
	let runningLength = 0;
	let previous = out[0];
	const max = points.length - 1;
	for (let index = 1; index < points.length; index += 1) {
		const point = last && index === max ? [points[index][0], points[index][1]] : vLrp(previous.point, points[index], t);
		if (point[0] === previous.point[0] && point[1] === previous.point[1]) continue;
		const step = vDist(point, previous.point);
		runningLength += step;
		if (index < max && !reachedMinimum) {
			if (runningLength < size) continue;
			reachedMinimum = true;
		}
		previous = { point, pressure: points[index][2], vector: vUni(vSub(previous.point, point)), distance: step, runningLength };
		out.push(previous);
	}
	out[0].vector = out[1]?.vector ?? [0, 0];
	return out;
};

/**
 * The outline of a stroke through `input` ({ x, y, pressure? } points), as a polygon: the pen's width eased by
 * its speed (or by real pressure from a stylus), the ends tapered or rounded. `last` finishes the end cap.
 */
export const freehand = (input, options = {}) => {
	const {
		size = 6,
		thinning = 0.5,
		smoothing = 0.5,
		streamline = 0.5,
		simulatePressure = true,
		taperStart = 0,
		taperEnd = 0,
		last = true,
	} = options;
	const points = strokePoints(input, { size, streamline, last });
	if (points.length === 0 || size <= 0) return [];
	const totalLength = points.at(-1).runningLength;
	if (totalLength < size * 0.6) {
		// A tap: a round dot where the pen touched.
		const center = points[0].point;
		const dot = [];
		for (let t = 0; t < 1; t += 1 / 16) dot.push(vRotAround([center[0] + size * 0.55, center[1]], center, Math.PI * 2 * t));
		return dot;
	}
	const minDistance = (size * smoothing) ** 2;
	const left = [];
	const right = [];
	let previousPressure = points.slice(0, 10).reduce((sum, point) => {
		let pressure = point.pressure;
		if (simulatePressure) {
			const speed = Math.min(1, point.distance / size);
			const rest = Math.min(1, 1 - speed);
			pressure = Math.min(1, sum + (rest - sum) * (speed * RATE_OF_PRESSURE_CHANGE));
		}
		return (sum + pressure) / 2;
	}, points[0].pressure);
	let radius = radiusOf(size, thinning, points.at(-1).pressure);
	let firstRadius;
	let previousVector = points[0].vector;
	let pl = points[0].point;
	let pr = pl;
	let tl = pl;
	let tr = pr;
	let previousWasSharp = false;
	const taperIn = (t) => t * (2 - t);
	const taperOut = (t) => (t - 1) * (t - 1) * (t - 1) + 1;
	for (let index = 0; index < points.length; index += 1) {
		let { pressure } = points[index];
		const { point, vector, distance: step, runningLength } = points[index];
		if (index < points.length - 1 && totalLength - runningLength < 3) continue;
		if (thinning) {
			if (simulatePressure) {
				const speed = Math.min(1, step / size);
				const rest = Math.min(1, 1 - speed);
				pressure = Math.min(1, previousPressure + (rest - previousPressure) * (speed * RATE_OF_PRESSURE_CHANGE));
			}
			radius = radiusOf(size, thinning, pressure);
		} else radius = size / 2;
		if (firstRadius === undefined) firstRadius = radius;
		const startScale = runningLength < taperStart ? taperIn(runningLength / taperStart) : 1;
		const endScale = totalLength - runningLength < taperEnd ? taperOut((totalLength - runningLength) / taperEnd) : 1;
		radius = Math.max(0.01, radius * Math.min(startScale, endScale));
		const nextVector = (index < points.length - 1 ? points[index + 1] : points[index]).vector;
		const nextDpr = index < points.length - 1 ? vDpr(vector, nextVector) : 1;
		const previousDpr = vDpr(vector, previousVector);
		const isSharp = previousDpr < 0 && !previousWasSharp;
		const nextIsSharp = nextDpr < 0;
		if (isSharp || nextIsSharp) {
			const offset = vMul(vPer(previousVector), radius);
			for (let t = 0; t <= 1; t += 1 / 13) {
				tl = vRotAround(vSub(point, offset), point, FIXED_PI * t);
				left.push(tl);
				tr = vRotAround(vAdd(point, offset), point, FIXED_PI * -t);
				right.push(tr);
			}
			pl = tl;
			pr = tr;
			if (nextIsSharp) previousWasSharp = true;
			continue;
		}
		previousWasSharp = false;
		if (index === points.length - 1) {
			const offset = vMul(vPer(vector), radius);
			left.push(vSub(point, offset));
			right.push(vAdd(point, offset));
			continue;
		}
		const offset = vMul(vPer(vLrp(nextVector, vector, nextDpr)), radius);
		tl = vSub(point, offset);
		if (index <= 1 || vDist2(pl, tl) > minDistance) {
			left.push(tl);
			pl = tl;
		}
		tr = vAdd(point, offset);
		if (index <= 1 || vDist2(pr, tr) > minDistance) {
			right.push(tr);
			pr = tr;
		}
		previousPressure = pressure;
		previousVector = vector;
	}
	const firstPoint = points[0].point;
	const lastPoint = points.length > 1 ? points.at(-1).point : vAdd(points[0].point, [1, 1]);
	if (points.length === 1 || left.length === 0) {
		const begin = vPrj(firstPoint, vUni(vPer(vSub(firstPoint, lastPoint))), -(firstRadius ?? radius));
		const dot = [];
		for (let t = 1 / 13; t <= 1; t += 1 / 13) dot.push(vRotAround(begin, firstPoint, FIXED_PI * 2 * t));
		return dot;
	}
	const startCap = [];
	if (!taperStart) {
		for (let t = 1 / 13; t <= 1; t += 1 / 13) startCap.push(vRotAround(right[0], firstPoint, FIXED_PI * t));
	}
	const endCap = [];
	const direction = vPer(vNeg(points.at(-1).vector));
	if (taperEnd) endCap.push(lastPoint);
	else {
		const begin = vPrj(lastPoint, direction, radius);
		for (let t = 1 / 29; t < 1; t += 1 / 29) endCap.push(vRotAround(begin, lastPoint, FIXED_PI * 3 * t));
	}
	return [...left, ...endCap, ...right.reverse(), ...startCap];
};

/** An outline polygon as an SVG path, smoothed through the midpoints of its edges. */
export const outlinePath = (outline) => {
	if (outline.length < 4) {
		return outline.length ? `${outline.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`).join(" ")} Z` : "";
	}
	const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
	const [a, b, c] = outline;
	let d = `M${a[0].toFixed(2)},${a[1].toFixed(2)} Q${b[0].toFixed(2)},${b[1].toFixed(2)} ${mid(b, c)[0].toFixed(2)},${mid(b, c)[1].toFixed(2)} T`;
	for (let index = 2; index < outline.length - 1; index += 1) {
		const [x, y] = mid(outline[index], outline[index + 1]);
		d += `${x.toFixed(2)},${y.toFixed(2)} `;
	}
	return `${d}Z`;
};

/** Seconds as a timeline says them: 0:18.60. */
export const formatTime = (seconds) => {
	// To the hundredth first, so 59.999 reads 1:00.00 and not 0:60.00.
	const safe = Math.round(Math.max(0, seconds) * 100) / 100;
	const minutes = Math.floor(safe / 60);
	return `${minutes}:${(safe - minutes * 60).toFixed(2).padStart(5, "0")}`;
};

/** A time as someone writes it ("18.6", "0:18.6", "1:02") in seconds; null when it isn't one. */
export const parseTime = (said) => {
	const text = String(said).trim();
	const match = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(text);
	if (!match) return null;
	return Number(match[1] ?? 0) * 60 + Number(match[2]);
};

/** A region as Claude gives it, "x,y,width,height" from 0 to 1; null when there's none. */
const regionOf = (region) => {
	if (region === undefined || region === null || region === "") return null;
	const [x, y, width, height] = (Array.isArray(region) ? region : String(region).split(",")).map(Number);
	if (![x, y, width, height].every(Number.isFinite)) throw new Error("A region is x,y,width,height, each from 0 to 1.");
	return { x, y, width, height };
};

/**
 * What someone names to draw on, as the kit reads it: an id from the outline (e14), a person's mark (#2), a
 * selector (css:.hero h1), an item of an edit's timeline (item:s09), a moment of media (@21.4, with a region
 * "x,y,width,height" from 0 to 1) or a stretch (@18.6-25.1), a picture opened on its own (picture, with a region for
 * part of it), and otherwise exact words on the page. An object passes through as it is.
 */
export const parseTarget = (said, region) => {
	if (said && typeof said === "object") return said;
	const text = String(said ?? "").trim();
	if (!text) return null;
	if (/^e\d+$/i.test(text)) return { ref: text.toLowerCase() };
	if (/^#\d+$/.test(text)) return { mark: Number(text.slice(1)) };
	// A picture has no time, so it's named as itself: all of it, or the part a region gives.
	if (/^picture$/i.test(text)) {
		const area = regionOf(region);
		return area ? { picture: true, region: area } : { picture: true };
	}
	if (text.startsWith("css:")) {
		const target = { selector: text.slice(4).trim() };
		const area = regionOf(region);
		return area ? { ...target, region: area } : target;
	}
	if (text.startsWith("item:")) return { item: text.slice(5).trim() };
	if (text.startsWith("thing:")) return { thing: text.slice(6).trim() };
	if (text.startsWith("@")) {
		const [from, to] = text.slice(1).split("-");
		const start = parseTime(from);
		if (start === null) throw new Error(`"${text}" isn't a time: write @21.4, @0:21.4 or @18.6-25.1.`);
		if (to !== undefined) {
			const end = parseTime(to);
			if (end === null || end <= start) throw new Error(`"${text}" isn't a stretch of time.`);
			return { from: start, to: end };
		}
		const target = { at: start };
		const area = regionOf(region);
		if (area) target.region = area;
		return target;
	}
	return { quote: text };
};

/** Where a region sits in a frame, in words: "the top right", "the middle", "most of the frame". */
export const regionWords = (region) => {
	if (region.width * region.height > 0.55) return "most of the frame";
	const cx = region.x + region.width / 2;
	const cy = region.y + region.height / 2;
	const across = cx < 0.36 ? "left" : cx > 0.64 ? "right" : "";
	const down = cy < 0.36 ? "top" : cy > 0.64 ? "bottom" : "";
	if (!across && !down) return "the middle of the frame";
	if (!across) return `the ${down} of the frame`;
	if (!down) return `the ${across} of the frame`;
	return `the ${down} ${across} of the frame`;
};
