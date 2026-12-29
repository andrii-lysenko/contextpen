/**
 * The easing of one animation, to see and to change: how it actually moved (the recorded frames), how it's made to
 * move now (its easing), and the curve the person wants, by dragging its two handles or drawing it by hand (fitted to
 * a cubic-bezier). The page plays either on the element itself, and the one wanted goes to Claude as numbers.
 */
import { bezierText, easeAt, fitBezier } from "./recording-words.js";

const W = 260;
const H = 176;
const LEFT = 30;
const RIGHT = W - 12;
const TOP = 10;
const BOTTOM = H - 18;
const SVGNS = "http://www.w3.org/2000/svg";
/** The least window width that has room for the card beside the panel (the panel keeps about 580 px). */
const BESIDE_FROM = 900;

/** Curves people reach for, by how they feel. */
export const PRESETS = [
	{ name: "Gentle", bezier: [0.25, 1, 0.5, 1] },
	{ name: "Snappy", bezier: [0.2, 0, 0, 1] },
	{ name: "Soft bounce", bezier: [0.34, 1.3, 0.64, 1] },
	{ name: "In and out", bezier: [0.65, 0, 0.35, 1] },
	{ name: "Linear", bezier: [0, 0, 1, 1] },
];

/**
 * The card sits above the panel it's in (its host), as tall as there's room for there, scrolling the rest with its
 * header kept in sight. Where that's too little and the window is wide, it sits beside the panel instead, the panel
 * making room on its right (ease-beside).
 */
export const EASING_STYLE = `
.ease { position: absolute; right: 0; bottom: calc(100% + 8px); width: 284px; max-height: calc(100vh - 100% - 92px); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
	box-sizing: border-box; padding: 0 12px 12px; background: var(--rec-bg); color: var(--rec-text);
	border-radius: 14px; box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 18px 48px rgba(20,20,20,.22); font: 12.5px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
.ease.beside { bottom: 0; right: auto; left: calc(100% + 8px); max-height: calc(100vh - 92px); }
.rec.ease-beside { right: 304px; }
.ease header { position: sticky; top: 0; z-index: 1; display: flex; align-items: baseline; gap: 6px; margin: 0 -12px 4px; padding: 10px 12px 4px; background: var(--rec-bg); }
.ease header b { font-weight: 650; font-size: 13px; }
.ease header .of { flex: 1; min-width: 0; color: var(--rec-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ease .graph { display: block; width: 100%; height: auto; touch-action: none; cursor: crosshair; user-select: none; }
.ease .graph .axis { stroke: var(--rec-line); stroke-width: 1; }
.ease .graph .tick { fill: var(--rec-muted); font: 9.5px -apple-system, system-ui, sans-serif; }
.ease .graph .measured { fill: var(--rec-muted); }
.ease .graph .before { fill: none; stroke: #adadb2; stroke-width: 1.5; stroke-dasharray: 2 3; }
.ease .graph .now { fill: none; stroke: var(--rec-muted); stroke-width: 1.5; stroke-dasharray: 5 4; }
.ease .graph .want { fill: none; stroke: #2563eb; stroke-width: 2.5; stroke-linecap: round; }
.ease .graph .arm { stroke: #2563eb; stroke-width: 1; opacity: .55; }
.ease .graph .handle { fill: var(--rec-bg); stroke: #2563eb; stroke-width: 2; cursor: grab; }
.ease .graph .handle:hover, .ease .graph .handle.held { fill: #2563eb; }
.ease .graph .ink { fill: none; stroke: #2563eb; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; opacity: .5; }
.ease .legend { display: flex; gap: 10px; margin: 2px 0 6px; color: var(--rec-muted); font-size: 11px; }
.ease .legend span::before { content: ""; display: inline-block; width: 14px; height: 0; margin-right: 4px; vertical-align: middle; border-top: 2px solid #2563eb; }
.ease .legend .k-now::before { border-top: 1.5px dashed var(--rec-muted); }
.ease .legend .k-measured::before { width: 4px; height: 4px; border: 0; border-radius: 50%; background: var(--rec-muted); }
.ease .legend .k-before::before { border-top: 1.5px dotted #adadb2; }
.ease .presets { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
.ease .presets button { padding: 3px 8px; border-radius: 999px; background: var(--rec-lane); font-size: 11.5px; }
.ease .presets button[aria-pressed="true"] { background: rgba(37,99,235,.14); color: #2563eb; }
.ease .row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.ease .row label { display: flex; align-items: center; gap: 5px; color: var(--rec-muted); }
.ease .row input { all: unset; box-sizing: border-box; width: 64px; height: 26px; padding: 0 6px; border-radius: 6px; background: var(--rec-lane); color: var(--rec-text); font: 12.5px -apple-system, system-ui, sans-serif; text-align: right; }
.ease .text { display: block; margin: -2px 0 8px; font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--rec-muted); user-select: all; }
.ease .hint { margin: 0 0 6px; color: var(--rec-muted); font-size: 11px; }
.ease .acts { display: flex; gap: 6px; }
.ease .acts .ask { margin-left: auto; background: #2563eb; color: #fff; font-weight: 600; }
.ease .acts .ask:hover { background: #1d4fd7; }
.ease .acts button { padding: 5px 9px; }
`;

const svg = (name, attributes = {}) => {
	const element = document.createElementNS(SVGNS, name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
	return element;
};

/**
 * An editor for one animation's easing, inside `host` (the review panel). `motion` is how it moved (motionOf);
 * `now` its easing as four numbers, or null when it isn't a cubic-bezier; `duration` in ms.
 */
export const createEasingEditor = ({ host, title, motion, now, duration, onTry, onAsk, onClose }) => {
	const card = document.createElement("aside");
	card.className = "ease";
	card.setAttribute("aria-label", "Easing");
	card.innerHTML = `
		<header><b>Easing</b><span class="of"></span><button class="x" type="button" aria-label="Close the easing">✕</button></header>
		<div class="legend"><span class="k-want">yours</span><span class="k-now">as it is</span><span class="k-measured">as it played</span><span class="k-before" hidden>before</span></div>
		<p class="hint">Drag the dots, or draw on the graph</p>
		<div class="presets"></div>
		<div class="row"><label>Over <input class="ms" type="number" min="50" max="5000" step="10" aria-label="Duration in milliseconds" /> ms</label></div>
		<output class="text"></output>
		<div class="acts"><button class="try-now" type="button" title="Play it on the page as it is">▶ As it is</button><button class="try-want" type="button" title="Play it on the page with your curve">▶ Yours</button><button class="ask" type="button" title="A mark for Claude: this easing and duration">Ask Claude</button></div>`;
	card.querySelector(".of").textContent = title;
	const graph = svg("svg", { class: "graph", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "The easing curve" });
	card.querySelector(".legend").before(graph);
	host.append(card);

	/**
	 * Above the panel where all of it fits; else, in a window wide enough to spare the room, beside the panel; else
	 * above it still, as tall as there's room for, scrolling.
	 */
	const place = () => {
		if (!card.isConnected) return;
		const room = host.getBoundingClientRect().top - 16;
		const beside = card.scrollHeight > room && innerWidth >= BESIDE_FROM;
		card.classList.toggle("beside", beside);
		host.classList.toggle("ease-beside", beside);
	};
	addEventListener("resize", place);

	// What the graph shows, from below where it starts to above where it ends, wide enough for every curve on it.
	const values = [...(motion?.points ?? []).map(([, y]) => y), ...(motion?.designed ? [1 + motion.overshoot, -motion.windup] : [])];
	let low = Math.min(-0.2, ...values.map((y) => y - 0.08));
	let high = Math.max(1.3, ...values.map((y) => y + 0.08));
	low = Math.max(low, -0.8);
	high = Math.min(high, 2.2);
	const toX = (x) => LEFT + x * (RIGHT - LEFT);
	const toY = (y) => TOP + ((high - y) / (high - low)) * (BOTTOM - TOP);
	const fromPoint = (event) => {
		const box = graph.getBoundingClientRect();
		const px = ((event.clientX - box.left) / box.width) * W;
		const py = ((event.clientY - box.top) / box.height) * H;
		return { x: (px - LEFT) / (RIGHT - LEFT), y: high - ((py - TOP) / (BOTTOM - TOP)) * (high - low) };
	};

	// The frame: where it starts and where it ends, and the time along.
	for (const [y, words] of [
		[0, "start"],
		[1, "end"],
	]) {
		graph.append(svg("line", { class: "axis", x1: LEFT, x2: RIGHT, y1: toY(y), y2: toY(y) }));
		const label = svg("text", { class: "tick", x: LEFT - 4, y: toY(y) + 3, "text-anchor": "end" });
		label.textContent = words;
		graph.append(label);
	}
	graph.append(svg("line", { class: "axis", x1: LEFT, x2: LEFT, y1: TOP, y2: BOTTOM }));
	const timeLabel = svg("text", { class: "tick", x: RIGHT, y: H - 4, "text-anchor": "end" });
	timeLabel.textContent = "time →";
	graph.append(timeLabel);

	const curvePath = (bezier) => {
		const points = [];
		for (let step = 0; step <= 60; step += 1) points.push(`${toX(step / 60).toFixed(1)},${toY(easeAt(bezier, step / 60)).toFixed(1)}`);
		return `M${points.join(" L")}`;
	};

	const before = svg("path", { class: "before" });
	const measured = svg("g", { class: "measured" });
	for (const [x, y] of motion?.points ?? []) measured.append(svg("circle", { cx: toX(x).toFixed(1), cy: toY(y).toFixed(1), r: 1.8 }));
	const nowPath = svg("path", { class: "now" });
	if (now) nowPath.setAttribute("d", curvePath(now));
	else card.querySelector(".k-now").hidden = true;
	if (!motion?.points?.length) card.querySelector(".k-measured").hidden = true;
	const want = svg("path", { class: "want" });
	const arms = [svg("line", { class: "arm" }), svg("line", { class: "arm" })];
	const handles = [svg("circle", { class: "handle", r: 5.5, tabindex: 0, "aria-label": "The first handle" }), svg("circle", { class: "handle", r: 5.5, tabindex: 0, "aria-label": "The second handle" })];
	const ink = svg("polyline", { class: "ink" });
	graph.append(before, measured, nowPath, ...arms, want, ink, ...handles);

	let bezier = now ? [...now] : [...PRESETS[0].bezier];
	const ms = card.querySelector(".ms");
	ms.value = String(Math.round(duration));
	const presets = card.querySelector(".presets");
	for (const preset of PRESETS) {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = preset.name;
		button.addEventListener("click", () => {
			bezier = [...preset.bezier];
			draw();
			onTry?.(bezier, wantedMs());
		});
		presets.append(button);
	}

	const draw = () => {
		want.setAttribute("d", curvePath(bezier));
		const [x1, y1, x2, y2] = bezier;
		const ends = [
			[0, 0, x1, y1],
			[1, 1, x2, y2],
		];
		ends.forEach(([ax, ay, bx, by], index) => {
			Object.entries({ x1: toX(ax), y1: toY(ay), x2: toX(bx), y2: toY(Math.min(Math.max(by, low), high)) }).forEach(([key, value]) => arms[index].setAttribute(key, value.toFixed(1)));
			handles[index].setAttribute("cx", toX(bx).toFixed(1));
			handles[index].setAttribute("cy", toY(Math.min(Math.max(by, low), high)).toFixed(1));
		});
		card.querySelector(".text").value = bezierText(bezier);
		for (const [index, button] of [...presets.children].entries()) button.setAttribute("aria-pressed", String(PRESETS[index].bezier.every((n, i) => Math.abs(n - bezier[i]) < 0.005)));
	};
	const wantedMs = () => Math.min(Math.max(Math.round(Number(ms.value) || duration), 50), 5000);

	// Dragging a handle moves it; dragging anywhere else on the graph draws a curve, fitted when the pen lifts.
	let held = null;
	let drawn = null;
	graph.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		graph.setPointerCapture(event.pointerId);
		const index = handles.indexOf(event.target);
		if (index >= 0) {
			held = index;
			handles[index].classList.add("held");
			return;
		}
		drawn = [fromPoint(event)];
		ink.setAttribute("points", "");
	});
	graph.addEventListener("pointermove", (event) => {
		const point = fromPoint(event);
		if (held !== null) {
			bezier[held * 2] = Math.round(Math.min(Math.max(point.x, 0), 1) * 100) / 100;
			bezier[held * 2 + 1] = Math.round(Math.min(Math.max(point.y, low), high) * 100) / 100;
			draw();
		} else if (drawn) {
			drawn.push(point);
			ink.setAttribute("points", drawn.map((one) => `${toX(one.x).toFixed(1)},${toY(one.y).toFixed(1)}`).join(" "));
		}
	});
	graph.addEventListener("pointerup", () => {
		if (held !== null) {
			handles[held].classList.remove("held");
			held = null;
			onTry?.(bezier, wantedMs());
			return;
		}
		if (!drawn) return;
		// The curve as drawn, read left to right, from where it starts to where it ends.
		const points = drawn.filter((point) => point.x >= -0.02 && point.x <= 1.02).sort((a, b) => a.x - b.x);
		drawn = null;
		ink.setAttribute("points", "");
		if (points.length < 4 || points.at(-1).x - points[0].x < 0.3) return;
		bezier = fitBezier([{ x: 0, y: 0 }, ...points.map((point) => ({ x: Math.min(Math.max(point.x, 0), 1), y: point.y })), { x: 1, y: 1 }], bezier);
		draw();
		onTry?.(bezier, wantedMs());
	});
	for (const [index, handle] of handles.entries()) {
		handle.addEventListener("keydown", (event) => {
			const step = event.shiftKey ? 0.1 : 0.02;
			const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key];
			if (!moves) return;
			event.preventDefault();
			event.stopPropagation();
			bezier[index * 2] = Math.round(Math.min(Math.max(bezier[index * 2] + moves[0], 0), 1) * 100) / 100;
			bezier[index * 2 + 1] = Math.round((bezier[index * 2 + 1] + moves[1]) * 100) / 100;
			draw();
		});
	}
	ms.addEventListener("keydown", (event) => event.stopPropagation());
	ms.addEventListener("change", () => (ms.value = String(wantedMs())));
	card.querySelector(".try-now").addEventListener("click", () => onTry?.(null));
	card.querySelector(".try-want").addEventListener("click", () => onTry?.(bezier, wantedMs()));
	card.querySelector(".ask").addEventListener("click", () => onAsk?.(bezier, wantedMs()));
	card.querySelector(".x").addEventListener("click", () => onClose?.());
	card.addEventListener("pointerdown", (event) => event.stopPropagation());
	// Esc in it closes it, as its ✕ does.
	card.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		onClose?.();
	});
	draw();
	place();

	return {
		element: card,
		/** Placed again, where the panel it's in grew or shrank. */
		place,
		/** The same animation in another recording, drawn faintly behind as it moved then. */
		setBefore: (other) => {
			const points = other?.points ?? [];
			before.setAttribute("d", points.length > 1 ? `M${points.map(([x, y]) => `${toX(x).toFixed(1)},${toY(Math.min(Math.max(y, low), high)).toFixed(1)}`).join(" L")}` : "");
			card.querySelector(".k-before").hidden = points.length < 2;
		},
		value: () => ({ bezier: [...bezier], duration: wantedMs() }),
		set: (next) => {
			bezier = [...next];
			draw();
		},
		destroy: () => {
			removeEventListener("resize", place);
			host.classList.remove("ease-beside");
			card.remove();
		},
	};
};
