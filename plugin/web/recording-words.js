/**
 * A recording in words, for Claude: what animated and when, how it was set (keyframes, timing, easing), how its
 * values actually moved (and where they went past where they ended), and where in the code it comes from: the CSS
 * rule and @keyframes, the line that called element.animate() or ran the requestAnimationFrame loop. Then the
 * frames the browser took too long over, and layout that shifted.
 *
 * Pure: the hub uses it for marks on a recording and for Claude's `record`; the kit for its review's labels.
 */

const sec = (ms) => `${(ms / 1000).toFixed(2)} s`;
const span = (from, to) => `${(from / 1000).toFixed(2)}–${(to / 1000).toFixed(2)} s`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const trim = (number, places = 1) => String(Math.round(number * 10 ** places) / 10 ** places);

/** An address as Claude can find it: without the cache-busting query a dev server adds. */
const plainUrl = (url) => String(url ?? "").replace(/\?[^#]*$/, "");

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** A frame of something's motion: a list that begins with its time. */
const isSample = (value) => Array.isArray(value) && Number.isFinite(value[0]);

/**
 * A recording's trace made sound: each of its lists a list of what it should hold, with nothing of the wrong shape
 * in it (a null where a frame was, a 3D object left without its frames), so what reads it (the words here, the
 * review) needn't look at each entry twice. What's wrong is left out and counted in `dropped.damaged`, so the words
 * and the review say the recording isn't whole: one kept before the hub kept recordings whole (cut for its size, it
 * had nulls in it), or one a page sent broken, reads as what's left of it rather than not at all. A sound trace
 * comes back as it was, entry for entry; the one given is never changed. Null for what isn't a recording.
 */
export const soundTrace = (trace) => {
	if (!isRecord(trace) || !Number.isFinite(trace.duration) || !Array.isArray(trace.animations)) return null;
	let damaged = 0;
	/**
	 * A list of the entries that are what they should be. One that isn't there is `missing` (nothing was lost); one
	 * that's something else than a list is an empty one.
	 */
	const listOf = (value, isRight, missing = undefined) => {
		if (value === undefined) return missing;
		if (!Array.isArray(value)) {
			damaged += 1;
			return [];
		}
		const kept = value.filter(isRight);
		damaged += value.length - kept.length;
		return kept.length === value.length ? value : kept;
	};
	/** An entry with one of its lists made sound: itself where the list was, a copy with the sound one where it wasn't. */
	const withList = (entry, key, isRight, missing = undefined) => {
		const list = listOf(entry[key], isRight, missing);
		return list === entry[key] ? entry : { ...entry, [key]: list };
	};
	/** A list of entries, each made sound by `mend`: the list itself where none of them changed. */
	const each = (list, mend) => {
		if (!list) return list;
		const mended = list.map(mend);
		return mended.every((entry, index) => entry === list[index]) ? list : mended;
	};
	const isRun = (run) => isRecord(run) && Number.isFinite(run.start);
	const isId = (id) => typeof id === "string" || typeof id === "number";
	const timed = (...keys) => (entry) => isRecord(entry) && keys.every((key) => Number.isFinite(entry[key]));
	const animations = each(listOf(trace.animations, isRun), (animation) => {
		const sound = withList(withList(animation, "keyframes", isRecord), "runs", isRun);
		const runs = each(sound.runs, (run) => withList(run, "keyframes", isRecord));
		return runs === sound.runs ? sound : { ...sound, runs };
	});
	const elements = each(listOf(trace.elements, (element) => isRecord(element) && isId(element.id), []), (element) => withList(element, "samples", isSample, []));
	const sound = {
		...trace,
		animations,
		elements,
		scripted: listOf(trace.scripted, isId, []),
		loops: listOf(trace.loops, timed("from", "to")),
		longFrames: each(listOf(trace.longFrames, timed("at", "duration"), []), (frame) => withList(frame, "scripts", isRecord)),
		shifts: each(listOf(trace.shifts, timed("at"), []), (shift) => withList(shift, "elements", (name) => typeof name === "string")),
		scroll: listOf(trace.scroll, (sample) => isSample(sample) && Number.isFinite(sample[1]) && Number.isFinite(sample[2])),
		films: listOf(trace.films, (film) => timed("startAt", "endAt")(film) && typeof film.id === "string"),
	};
	if (trace.three !== undefined) {
		if (isRecord(trace.three)) {
			const named = (object) => isRecord(object) && typeof object.kind === "string" && typeof object.name === "string";
			const objects = each(listOf(trace.three.objects, named, []), (object) => withList(object, "samples", isSample, []));
			// A 3D object that moved has at least two frames: with fewer left, nothing can be said of how it moved.
			const moved = objects.filter((object) => object.samples.length > 1);
			damaged += objects.length - moved.length;
			const clips = listOf(trace.three.clips, timed("from", "to"), []);
			const same = moved.length === objects.length && objects === trace.three.objects && clips === trace.three.clips;
			sound.three = same ? trace.three : { ...trace.three, objects: moved.length === objects.length ? objects : moved, clips };
		} else {
			damaged += 1;
			delete sound.three;
		}
	}
	// A list a recording may do without (its loops, its scroll, its films), it still doesn't have.
	for (const key of Object.keys(sound)) if (sound[key] === undefined) delete sound[key];
	if (trace.dropped !== undefined && !isRecord(trace.dropped)) delete sound.dropped;
	if (damaged) sound.dropped = { ...(sound.dropped ?? {}), damaged: (Number(sound.dropped?.damaged) || 0) + damaged };
	return sound;
};

/** Where a call was made: "fadeIn at http://localhost:5173/src/hero.js:12". */
export const siteWords = (site, fileOf = plainUrl) =>
	site
		? `${site.fn ? `${site.fn} at ` : ""}${fileOf(site.url)}:${site.line}${site.within ? ` (in ${site.within})` : ""}${site.library ? " (inside a library: find the call in the page's code)" : ""}`
		: "";

/** When an animation is seen to start: after its delay. */
export const beginsAt = (animation) => Math.max(0, animation.start + Math.max(0, animation.delay || 0) / Math.abs(animation.playbackRate || 1));

/** An animation's timing: "450 ms, easing cubic-bezier(…), once". CSS animations keep their easing on the keyframes. */
export const timingWords = (animation) => {
	if (animation.scroll) return "driven by scrolling: its progress follows the scroll position, not time";
	const parts = [`${trim(animation.duration, 0)} ms`];
	if (animation.delay) parts.push(`after a ${trim(animation.delay, 0)} ms delay`);
	const keyEasings = [...new Set((animation.keyframes ?? []).slice(0, -1).map((frame) => frame.easing).filter(Boolean))];
	if (animation.easing && animation.easing !== "linear") parts.push(`easing ${animation.easing}`);
	else if (keyEasings.length === 1 && keyEasings[0] !== "linear") parts.push(`easing ${keyEasings[0]} (on each keyframe)`);
	else if (keyEasings.length > 1) parts.push(`easings by keyframe: ${keyEasings.join(", ")}`);
	else parts.push("linear");
	const times = animation.iterations;
	parts.push(times === "infinite" ? "repeating forever" : times === 1 ? "once" : `${trim(times)} times`);
	if (animation.direction && animation.direction !== "normal") parts.push(animation.direction);
	if (animation.playbackRate && animation.playbackRate !== 1) parts.push(`at ${animation.playbackRate}× speed`);
	return parts.join(", ");
};

/** Keyframes as written: "0% transform: translateY(24px); opacity: 0 | 100% transform: none; opacity: 1". */
export const keyframeWords = (keyframes) =>
	(keyframes ?? [])
		.map((frame) => {
			const props = Object.entries(frame.props ?? {}).map(([key, value]) => `${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}: ${value}`);
			return `${trim(frame.offset * 100, 0)}% ${props.join("; ") || "(as it is)"}`;
		})
		.join(" | ");

/** The CSS that sets it: "set by .card.enter { … } in http://…/styles.css; @keyframes pop in …". */
export const cssWords = (css, fileOf = plainUrl) => {
	if (!css) return "";
	const parts = [];
	if (css.rule) parts.push(`${css.rule.selector} in ${css.rule.file === "a <style> in the page" || css.rule.file === "the page" ? css.rule.file : fileOf(css.rule.file)}`);
	if (css.keyframes) parts.push(`its @keyframes in ${css.keyframes.file === "a <style> in the page" ? css.keyframes.file : fileOf(css.keyframes.file)}`);
	return parts.length ? `set by ${parts.join("; ")}` : "";
};

/**
 * What each sample's columns are: [t, translateX, translateY, scale, rotate, opacity, x, y, width, height, scaleY].
 * Where it is (x, y) is on the page; a recording made before scaleY was measured has ten columns, and before it was
 * on the page, x and y were on the screen.
 */
const CHANNELS = [
	{ name: "translateX", index: 1, unit: " px", epsilon: 0.5 },
	{ name: "translateY", index: 2, unit: " px", epsilon: 0.5 },
	// Its scale across; up and down too, unless that was another (scaleY).
	{ name: "scale", index: 3, unit: "×", epsilon: 0.01 },
	{ name: "scaleY", index: 10, unit: "×", epsilon: 0.01 },
	{ name: "rotate", index: 4, unit: "°", epsilon: 0.5 },
	{ name: "opacity", index: 5, unit: "", epsilon: 0.01 },
	// Where it is and how big: said only when no transform moved it, which would move these as well.
	{ name: "left edge", index: 6, unit: " px", epsilon: 0.5, box: true },
	{ name: "top edge", index: 7, unit: " px", epsilon: 0.5, box: true },
	{ name: "width", index: 8, unit: " px", epsilon: 0.5, box: true },
	{ name: "height", index: 9, unit: " px", epsilon: 0.5, box: true },
];
const TRANSFORMS = [1, 2, 3, 4, 10];

const kebab = (name) => (name.startsWith("--") ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`));
/** Properties that move an element by its transform: these move where its box shows as well. */
const TRANSFORM_PROPS = /^(transform|translate|scale|rotate|offset(-.+)?|perspective|zoom)$/;
/** The transform's columns each of the translate, scale and rotate properties moves; the others may move all of them. */
const TRANSFORM_PARTS = { translate: [1, 2], scale: [3, 10], rotate: [4] };
/** Properties that move it in the layout or change its size. */
const BOX_PROPS = /^(left|top|right|bottom|inset.*|width|height|(min|max)-(width|height|block-size|inline-size)|block-size|inline-size|margin.*|padding.*|flex.*|grid.*|gap|row-gap|column-gap|border(-.+)?-width|font-size|line-height|aspect-ratio)$/;

/** The properties an animation sets: its keyframes', and for a transition, its property. */
const propsOf = (animation) => {
	const props = new Set((animation.keyframes ?? []).flatMap((frame) => Object.keys(frame.props ?? {})).map(kebab));
	if (animation.kind === "css-transition" && animation.name) props.add(kebab(animation.name));
	return props;
};

/**
 * The columns of an element's frames an animation can move: a transform's, its opacity's, where its box is and how
 * big. One that sets a colour moves none of them; one whose keyframes aren't known (or that sets a CSS variable,
 * which any of them can use) may move them all.
 */
export const channelsOf = (animation, channels = CHANNELS) => {
	const props = [...propsOf(animation)];
	if (!props.length || props.some((prop) => prop === "all" || prop.startsWith("--"))) return channels;
	const moves = new Set(props.filter((prop) => TRANSFORM_PROPS.test(prop)).flatMap((prop) => TRANSFORM_PARTS[prop] ?? TRANSFORMS));
	const sizes = props.some((prop) => BOX_PROPS.test(prop));
	return channels.filter((channel) => (channel.index === 5 ? props.includes("opacity") : channel.box ? moves.size > 0 || sizes : moves.has(channel.index)));
};

/** The channels an animation moves on its element: where one sticks as the page scrolls, not where its box is. */
const channelsOn = (animation, element) => channelsOf(animation).filter((channel) => !(channel.box && element?.sticky));

/**
 * An animation's runs, each as an animation: a CSS transition turned back or run again (a hover in and out) is one
 * record, its later runs in `runs`.
 */
export const runsOf = (animation) => [
	animation,
	...(animation.runs ?? []).map((run, index) => ({ ...animation, cut: false, ...run, runs: undefined, run: index + 1 })),
];

/** A three.js object's samples: [t, position x, y, z, rotation x, y, z (degrees), scale x, y, z]. */
const THREE_CHANNELS = [
	{ name: "position x", index: 1, unit: "", epsilon: 0.005 },
	{ name: "position y", index: 2, unit: "", epsilon: 0.005 },
	{ name: "position z", index: 3, unit: "", epsilon: 0.005 },
	{ name: "rotation x", index: 4, unit: "°", epsilon: 0.5 },
	{ name: "rotation y", index: 5, unit: "°", epsilon: 0.5 },
	{ name: "rotation z", index: 6, unit: "°", epsilon: 0.5 },
	{ name: "scale x", index: 7, unit: "×", epsilon: 0.005 },
	{ name: "scale y", index: 8, unit: "×", epsilon: 0.005 },
	{ name: "scale z", index: 9, unit: "×", epsilon: 0.005 },
];

/** How a value got from its start to its end: steadily, easing in or out, or both. */
const paceOf = (points, first, last) => {
	if (points.length < 6 || Math.abs(last - first) < 1e-6) return "";
	const t0 = points[0][0];
	const length = points.at(-1)[0] - t0;
	if (length <= 0) return "";
	const when = (share) => {
		const point = points.find(([, value]) => (value - first) / (last - first) >= share);
		return point ? (point[0] - t0) / length : 1;
	};
	// Against a steady pace, which is halfway at half the time and a tenth of the way at a tenth.
	const [a, b, c] = [when(0.1), when(0.5), when(0.9)];
	if (b < 0.44) return "quick at first, slowing to the end (eases out)";
	if (b > 0.56) return "slow at first, quick at the end (eases in)";
	if (a > 0.17 && c < 0.83) return "slow at both ends (eases in and out)";
	return "at a steady speed";
};

/**
 * How an element actually moved over a stretch, value by value: "translateY 24 → -6.2 px at 0.27 s (past where it
 * ends) → 0 px". Values that didn't change aren't said. `channels` says what the samples' columns are (an element's,
 * or a three.js object's).
 */
export const motionWords = (samples, from, to, channels = CHANNELS) => {
	const all = samples ?? [];
	let first = all.findIndex(([t]) => t >= from - 1);
	let last = all.findLastIndex(([t]) => t <= to + 1);
	if (first < 0 || last < first) return "";
	// The frames just either side: the value it came from, and the one it settled on as it ended.
	while (first > 0 && from - all[first - 1][0] < 40) first -= 1;
	while (last < all.length - 1 && all[last + 1][0] - to < 40) last += 1;
	const inside = all.slice(first, last + 1);
	if (inside.length < 2) return "";
	const moved = new Set();
	const parts = [];
	// Scaled one way more than the other: its scale across and up and down are said apart.
	const apart = channels.some((channel) => channel.index === 10) && inside.some((sample) => sample[10] !== undefined && Math.abs(sample[10] - sample[3]) >= 0.01);
	for (const channel of channels) {
		if (channel.box && TRANSFORMS.some((index) => moved.has(index))) continue;
		// A column a recording doesn't have (made before it was measured).
		if (inside[0][channel.index] === undefined) continue;
		if (channel.index === 10 && !apart) continue;
		const name = channel.index === 3 && apart ? "scaleX" : channel.name;
		const points = inside.map((sample) => [sample[0], sample[channel.index]]);
		const values = points.map(([, value]) => value);
		const low = Math.min(...values);
		const high = Math.max(...values);
		if (high - low < channel.epsilon) continue;
		moved.add(channel.index);
		const first = values[0];
		const last = values.at(-1);
		const places = channel.unit === "" || channel.unit === "×" ? 2 : 1;
		const say = (value) => `${trim(value, places)}${channel.unit}`;
		// Past both ends, it went further than it settled: the overshoot or the wind-up a person sees.
		const beyond = points.find(([, value]) => value > Math.max(first, last) + channel.epsilon || value < Math.min(first, last) - channel.epsilon);
		let words = `${name} ${say(first)}`;
		if (beyond) {
			const extreme = points.reduce((best, point) => (Math.abs(point[1] - last) > Math.abs(best[1] - last) && (point[1] > Math.max(first, last) || point[1] < Math.min(first, last)) ? point : best), beyond);
			const past = Math.abs(extreme[1] - last) < Math.abs(extreme[1] - first) ? "past where it ends" : "the other way first";
			words += ` → ${say(extreme[1])} at ${sec(extreme[0])} (${past})`;
		}
		words += ` → ${say(last)}`;
		const pace = beyond ? "" : paceOf(points, first, last);
		parts.push(pace ? `${words}, ${pace}` : words);
	}
	return parts.join("; ");
};

const overlaps = (item, from, to) => item.start < to && (item.end ?? Infinity) > from;

/**
 * A recording in words: all of it, or a stretch of it (`from`, `to` in ms), or one element's part (`selector`).
 * `fileOf` turns a page's address into a file Claude can open, where the hub knows it.
 */
/** A CSS module's animation name ("BubboScene_sun___ij1n") as its component and part; null for a plain name. */
const MODULE_NAME = /^([A-Za-z][A-Za-z0-9]*)_([A-Za-z0-9-]+?)_{2,}[A-Za-z0-9_-]+$/;

/** An endless animation going on all through the recording, from before it: the page's background motion. */
/**
 * An endless loop that was already going: running before recording began, or, recorded from the page's start, from
 * as it loaded (by when its motion was first measured).
 */
export const isBackgroundLoop = (animation, settled = 0) => animation.iterations === "infinite" && !animation.scroll && animation.start <= settled && animation.end === null;

/** Until when a loop counts as already going: recording began, or, from the page's start, motion was first measured. */
export const settledAt = (trace) => (trace.fromStart ? Math.max(0, trace.sampledFrom ?? 0) + 50 : 0);

/**
 * Background loops in one line, by what they belong to: "BubboScene: sun 6 s, sway 5 s ×3; emberPulse 3.2 s ×3".
 * Each in full is asked for with `all`.
 */
const loopsWords = (loops) => {
	const groups = new Map();
	for (const animation of loops) {
		const module = MODULE_NAME.exec(animation.name ?? "");
		const group = module ? module[1] : animation.name || animation.site?.fn || animation.site?.within || "unnamed";
		const part = module ? module[2] : "";
		if (!groups.has(group)) groups.set(group, new Map());
		const parts = groups.get(group);
		if (!parts.has(part)) parts.set(part, []);
		parts.get(part).push(animation.duration);
	}
	const length = (durations) => {
		const low = Math.min(...durations);
		const high = Math.max(...durations);
		const times = durations.length > 1 ? ` ×${durations.length}` : "";
		return `${trim(low / 1000, 1)}${high !== low ? `–${trim(high / 1000, 1)}` : ""} s${times}`;
	};
	return [...groups]
		.map(([group, parts]) => {
			const named = [...parts].filter(([part]) => part);
			const bare = parts.get("");
			if (!named.length) return `${group} ${length(bare)}`;
			return `${group}: ${named.map(([part, durations]) => `${part} ${length(durations)}`).join(", ")}${bare ? `, and ${length(bare)}` : ""}`;
		})
		.join("; ");
};

/**
 * three.js objects that look alike (unnamed, of one kind), moved alike: one line for them, not one each. Gives the
 * groups of three or more; the rest are said one by one.
 */
const threeGroups = (objects) => {
	const byLook = new Map();
	for (const object of objects) {
		const key = `${object.kind}|${object.name}`;
		if (!byLook.has(key)) byLook.set(key, []);
		byLook.get(key).push(object);
	}
	return [...byLook.values()].filter((group) => group.length >= 3);
};

/**
 * The selectors that name one element of a recording: the one asked for, and, where it names a recorded element or a
 * filmed canvas, both of its own (the recording's short one, and the kit's, which a mark drawn on it carries).
 */
const selectorsFor = (trace, selector) => {
	const names = new Set([selector]);
	for (const one of [...(trace.elements ?? []), ...(trace.films ?? [])]) {
		if (one.selector !== selector && one.path !== selector) continue;
		if (one.selector) names.add(one.selector);
		if (one.path) names.add(one.path);
	}
	return names;
};

/**
 * When an element's values changed in a stretch, on some of its channels: the first and last frames that did. A slow
 * drift counts, though each frame moves it less than a value has to move in all to be said.
 */
const changedWithin = (samples, channels, from, to) => {
	let first = null;
	let last = null;
	for (let index = 1; index < samples.length; index += 1) {
		const [before, after] = [samples[index - 1], samples[index]];
		if (after[0] < from - 1 || before[0] > to + 1) continue;
		if (!channels.some((channel) => before[channel.index] !== undefined && Math.abs(after[channel.index] - before[channel.index]) >= channel.epsilon / 10)) continue;
		first ??= before[0];
		last = after[0];
	}
	return first === null ? null : [Math.max(first, from), Math.min(last, to)];
};

/** What the recording's limits left out, in a line; empty when nothing was. */
const droppedWords = (dropped) => {
	if (!dropped || !(dropped.animations || dropped.elements || dropped.samples || dropped.damaged)) return "";
	const parts = [
		dropped.animations ? `${plural(dropped.animations, "more animation")} weren't kept` : "",
		dropped.elements ? `${plural(dropped.elements, "more element")} moved without their frames being kept` : "",
		dropped.samples ? `${plural(dropped.samples, "more frame")} of motion weren't measured` : "",
	].filter(Boolean);
	// Not the recorder's limits: a recording that wasn't kept whole (see soundTrace).
	const damaged = dropped.damaged ? `${plural(dropped.damaged, "part")} of the recording ${dropped.damaged === 1 ? "wasn't" : "weren't"} kept whole and ${dropped.damaged === 1 ? "is" : "are"} left out, so some of what moved isn't here: record again to have all of it.` : "";
	const limits = parts.length ? `The recording hit its limits, so some of what moved isn't in it: ${parts.join("; ")}. Record a shorter stretch to have all of it.` : "";
	return [limits, damaged && `${damaged.charAt(0).toUpperCase()}${damaged.slice(1)}`].filter(Boolean).join(" ");
};

export const traceText = (trace, { from = 0, to = Infinity, selector = null, fileOf = plainUrl, heading = true, all = false, id = null } = {}) => {
	const end = Math.min(to, trace.duration);
	const elements = new Map((trace.elements ?? []).map((element) => [element.id, element]));
	const lines = [];
	if (heading) {
		const where = trace.fromStart ? "from the page's start (it was reloaded to record)" : "from when recording began";
		lines.push(`Recording of "${trace.title || trace.url}" (${plainUrl(trace.url)}), ${sec(trace.duration)} ${where}. Times are seconds from that start.`);
		if (trace.reducedMotion) lines.push("The browser asked for reduced motion: the page may have shown less than it does for most people.");
		if (trace.hidden) {
			lines.push(
				"The page was out of sight while recording (a background tab, or a pane that's closed), so the browser ran little of its motion: what animated is known from its timing more than its frames, and a script's own requestAnimationFrame loop may not have run. Ask the person to bring the page into view and record again."
			);
		}
		if (trace.fromStart && trace.sampledFrom > 100) lines.push(`How things moved is measured from ${sec(trace.sampledFrom)}; what animated before that is known from its keyframes.`);
	}
	if (from > 0 || to < trace.duration) lines.push(`In ${span(from, end)}:`);
	// The lines before what moved: the heading's (more than one where it says reduced motion or out of sight) and the
	// stretch's.
	const headed = lines.length;
	// One element's part: named by any of its selectors.
	const names = selector ? selectorsFor(trace, selector) : null;
	const named = (...selectors) => !names || selectors.some((one) => one && names.has(one));
	const chosen = (elementId) => named(elements.get(elementId)?.selector, elements.get(elementId)?.path);
	const chosenAnimation = (animation) => (animation.element ? chosen(animation.element) : named(animation.target?.selector, animation.target?.path));
	const animations = (trace.animations ?? []).filter((animation) => chosenAnimation(animation) && runsOf(animation).some((run) => overlaps(run, from, end)));
	// What moved first: the page's endless background loops are said in one line at the end, unless all is asked for
	// (or one element is, whose part is said whole).
	const settled = settledAt(trace);
	const background = all || selector ? [] : animations.filter((animation) => isBackgroundLoop(animation, settled));
	const shown = animations.filter((animation) => !background.includes(animation));
	/**
	 * How a run moved its element as it played: only what that run animates (a colour's moves nothing). One on its
	 * ::before or ::after moves that, not the element whose frames these are.
	 */
	const played = (run, element) => {
		if (!element || run.pseudo) return "";
		const stop = run.end ?? trace.duration;
		const begins = Math.min(beginsAt(run), stop);
		const channels = channelsOn(run, element);
		return channels.length ? motionWords(element.samples, Math.max(begins, from), Math.min(stop, end), channels) : "";
	};
	const stateOf = (run) => (run.scroll ? "" : run.end === null ? " (still running when recording stopped)" : run.cut ? " (cut short: it stopped before its end, turned back or cancelled)" : "");
	for (const animation of shown.slice(0, 40)) {
		const element = elements.get(animation.element);
		const who = element ? `${element.name} (css: ${element.selector})` : animation.target ? `${animation.target.name} (css: ${animation.target.selector})` : "an element";
		const [first, ...later] = runsOf(animation).filter((run) => overlaps(run, from, end));
		const stop = first.end ?? trace.duration;
		const begins = Math.min(beginsAt(first), stop);
		const what =
			animation.kind === "css-animation"
				? `CSS animation "${animation.name}"`
				: animation.kind === "css-transition"
					? `CSS transition of ${animation.name}`
					: `Web Animation${animation.name ? ` "${animation.name}"` : ""}`;
		lines.push(`- ${span(begins, stop)}${stateOf(first)} · ${who} — ${what}: ${timingWords(first)}`);
		if (first.keyframes?.length) lines.push(`    keyframes: ${keyframeWords(first.keyframes)}`);
		const moved = played(first, element);
		if (moved) lines.push(`    as it played: ${moved}`);
		// A transition turned back or run again: each later run, when and how it moved.
		for (const run of later.slice(0, 8)) {
			const again = played(run, element);
			const runStop = run.end ?? trace.duration;
			const how = again ? `, as it played: ${again}` : run.keyframes?.length ? `, keyframes: ${keyframeWords(run.keyframes)}` : "";
			lines.push(`    again ${span(Math.min(beginsAt(run), runStop), runStop)}${stateOf(run)}${how}`);
		}
		if (later.length > 8) lines.push(`    and ${plural(later.length - 8, "more time")}`);
		const origin = animation.kind === "web-animation" ? (animation.site ? `started by ${siteWords(animation.site, fileOf)}` : "") : cssWords(animation.css, fileOf);
		if (origin) lines.push(`    ${origin}`);
	}
	if (shown.length > 40) lines.push(`- and ${plural(shown.length - 40, "more animation")}`);
	// What moved on an animated element that none of its animations moves: a script's doing, or its layout's.
	const theirs = new Map();
	for (const animation of animations) if (animation.element) theirs.set(animation.element, [...(theirs.get(animation.element) ?? []), animation]);
	for (const [elementId, list] of theirs) {
		const element = elements.get(elementId);
		if (!element?.samples?.length) continue;
		// What its own animations move; one on its ::before or ::after moves none of the element's.
		const explained = new Set(list.flatMap((animation) => runsOf(animation).flatMap((run) => (run.pseudo ? [] : channelsOn(run, element).map((channel) => channel.index)))));
		// Before frames were on the page (eleven columns), where a box was moved with the scroll: not said.
		const onPage = element.samples[0].length > 10;
		const rest = CHANNELS.filter((channel) => !explained.has(channel.index) && !(channel.box && (element.sticky || !onPage)));
		const moved = rest.length ? motionWords(element.samples, from, end, rest) : "";
		const when = moved ? changedWithin(element.samples, rest, from, end) : null;
		if (!when) continue;
		lines.push(`- ${span(...when)} · ${element.name} (css: ${element.selector}) — moved otherwise, by none of its animations (a script, or its layout): ${moved}`);
	}
	// What a script moved itself, with no animation the browser knows of: told by how it moved, and the loops then.
	const loops = (trace.loops ?? []).filter((loop) => loop.from < end && loop.to > from);
	for (const id of trace.scripted ?? []) {
		const element = elements.get(id);
		if (!element || !chosen(id)) continue;
		const channels = CHANNELS.filter((channel) => !(channel.box && element.sticky));
		const moved = motionWords(element.samples, from, end, channels);
		if (!moved) continue;
		const times = element.samples.filter(([t]) => t >= from && t <= end).map(([t]) => t);
		lines.push(`- ${span(times[0] ?? from, times.at(-1) ?? end)} · ${element.name} (css: ${element.selector}) — moved by a script (no CSS or Web Animation): ${moved}`);
	}
	if (loops.length) {
		lines.push(
			`- requestAnimationFrame loops then: ${loops
				.slice(0, 8)
				.map((loop) => `${siteWords(loop.site, fileOf)} (${span(loop.from, loop.to)}, ${plural(loop.frames, "frame")})`)
				.join("; ")}`
		);
	}
	// A three.js scene's own motion: the animation clips that played, and each object that moved, by its name.
	const three = trace.three ?? null;
	const inCanvas = (item) => named(item.canvas, item.path);
	for (const clip of (three?.clips ?? []).filter((one) => one.from < end && one.to >= from && inCanvas(one)).slice(0, 20)) {
		lines.push(
			`- ${span(clip.from, clip.to)} · three.js animation clip "${clip.name}" on ${clip.root} — ${trim(clip.duration / 1000, 2)} s, ${clip.loop}${clip.timeScale !== 1 ? `, at ${trim(clip.timeScale, 2)}×` : ""} (an AnimationMixer's)`
		);
	}
	const objects = (three?.objects ?? []).filter(inCanvas);
	const grouped = all ? [] : threeGroups(objects);
	for (const group of grouped) {
		const times = group.flatMap((object) => object.samples.filter(([t]) => t >= from && t <= end).map(([t]) => t));
		if (!times.length) continue;
		const moved = group.map((object) => motionWords(object.samples, from, end, THREE_CHANNELS)).filter(Boolean);
		const channels = [...new Set(moved.flatMap((words) => [...words.matchAll(/(position|rotation|scale) [xyz]/g)].map((match) => match[0])))];
		const steady = moved.length && moved.every((words) => !/eases|past where|the other way/.test(words));
		const ids = group.map((object) => `thing:${object.id}`);
		lines.push(
			`- ${span(Math.min(...times), Math.max(...times))} · ${group.length} three.js ${/(sh|ch|x)$/.test(group[0].kind) ? `${group[0].kind}es` : group[0].kind.endsWith("s") ? group[0].kind : `${group[0].kind}s`} ${group[0].name} [${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ", …" : ""}] — each moved: ${channels.join(", ")}${steady ? ", at a steady speed" : ""}`
		);
	}
	for (const object of objects.filter((one) => !grouped.flat().includes(one)).slice(0, 30)) {
		const moved = motionWords(object.samples, from, end, THREE_CHANNELS);
		if (!moved) continue;
		const times = object.samples.filter(([t]) => t >= from && t <= end).map(([t]) => t);
		lines.push(
			`- ${span(times[0] ?? from, times.at(-1) ?? end)} · the three.js ${object.kind} ${object.name}${object.detail ? ` (${object.detail})` : ""} [thing:${object.id}] — moved: ${moved}`
		);
	}
	// What's drawn in a canvas isn't in the page's layout: it was filmed, and a sheet of its frames is a picture to look at.
	for (const film of (trace.films ?? []).filter((one) => one.startAt < end && one.endAt > from && named(one.selector, one.path))) {
		const sheet = film.sheet ? `; a sheet of its frames, every ${sec(film.sheetEvery ?? 500)}: ${film.sheet} (open it to see what moved)` : "";
		lines.push(
			`- ${span(film.startAt, film.endAt)} · ${film.name} (css: ${film.selector}, ${trim(film.width, 0)}×${trim(film.height, 0)}) — a canvas: what's drawn in it isn't in the page's layout, so it was filmed${sheet}`
		);
	}
	const slow = (trace.longFrames ?? []).filter((frame) => frame.at >= from - 16 && frame.at <= end && (!selector || frame.duration > 0));
	for (const frame of slow.slice(0, 10)) {
		const scripts = frame.scripts?.length ? `: ${frame.scripts.map((script) => `${script.fn ? `${script.fn} in ` : ""}${fileOf(script.url)} (${trim(script.duration, 0)} ms)`).join(", ")}` : "";
		lines.push(`- ${sec(frame.at)}: a frame took ${trim(frame.duration, 0)} ms, so the motion stuttered${scripts}`);
	}
	// Scrolling: when the page moved under the pointer, and how far.
	const scrolled = (trace.scroll ?? []).filter(([t]) => t >= from && t <= end);
	if (!selector && scrolled.length > 1) {
		const [first, last] = [scrolled[0], scrolled.at(-1)];
		if (first[2] !== last[2] || first[1] !== last[1]) lines.push(`- ${span(first[0], last[0])}: the page scrolled from y ${first[2]} to ${last[2]} px${first[1] !== last[1] ? ` (x ${first[1]} to ${last[1]})` : ""}`);
	}
	for (const shift of (trace.shifts ?? []).filter((one) => one.at >= from && one.at <= end).slice(0, 10)) {
		lines.push(`- ${sec(shift.at)}: the layout shifted (${trim(shift.value, 3)})${shift.elements?.length ? `: ${shift.elements.join(", ")} moved` : ""}`);
	}
	if (background.length) {
		const whole = id ? `record with recording ${id} and all, or contextpen recording ${id} --all` : "ask for all of it";
		lines.push(`- Looping all through, ${trace.fromStart ? "from as the page loaded" : "from before the recording"} (${plural(background.length, "endless animation")}): ${loopsWords(background)}. Each in full: ${whole}.`);
	}
	if (lines.length === headed) lines.push("- nothing moved then.");
	// Said last, after what's known: what may be missing from it.
	const missing = droppedWords(trace.dropped);
	if (missing) lines.push(`- ${missing}`);
	return lines.join("\n");
};

/** A short label for an animation on the review's timeline: "pop · 450 ms". */
export const animationLabel = (animation) =>
	`${animation.name || animation.site?.fn || animation.site?.within || "animation"} · ${trim(animation.duration, 0)} ms`;

// --- Easing --------------------------------------------------------------------------------------------------------

const KEYWORD_EASINGS = { linear: [0, 0, 1, 1], ease: [0.25, 0.1, 0.25, 1], "ease-in": [0.42, 0, 1, 1], "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1] };

/** An easing as its cubic-bezier's four numbers; null for one that isn't one (steps(), linear(…)). */
export const bezierOf = (easing) => {
	const text = String(easing ?? "").trim();
	if (KEYWORD_EASINGS[text]) return KEYWORD_EASINGS[text];
	const match = /^cubic-bezier\(([^)]+)\)$/.exec(text);
	if (!match) return null;
	const numbers = match[1].split(",").map(Number);
	return numbers.length === 4 && numbers.every(Number.isFinite) ? numbers : null;
};

export const bezierText = (bezier) => `cubic-bezier(${bezier.map((number) => trim(number, 2)).join(", ")})`;

/** Where a cubic-bezier easing is at a share of its time: its y for an x. */
export const easeAt = ([x1, y1, x2, y2], x) => {
	const along = (t, a, b) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3;
	let low = 0;
	let high = 1;
	for (let step = 0; step < 32; step += 1) {
		const middle = (low + high) / 2;
		if (along(middle, x1, x2) < x) low = middle;
		else high = middle;
	}
	return along((low + high) / 2, y1, y2);
};

/** Curves to start a fit from: the common ones, so a fit lands on numbers a person would write. */
const FIT_STARTS = [
	[0.25, 0.1, 0.25, 1],
	[0.33, 1, 0.68, 1],
	[0.42, 0, 1, 1],
	[0.65, 0, 0.35, 1],
	[0, 0, 1, 1],
	[0.34, 1.3, 0.64, 1],
	[0.34, 1.56, 0.64, 1],
	[0.36, -0.4, 0.6, 1],
];

/**
 * The cubic-bezier nearest a curve drawn by hand ({ x, y } from 0 to 1, starting at 0, 0 and ending at 1, 1): from
 * each of the common curves, each number nudged in turn, in shrinking steps, while the curve comes closer; the
 * closest wins, and of two as close, the one that stays within its start and end.
 */
export const fitBezier = (points, start = [0.25, 0.1, 0.25, 1]) => {
	const along = points.filter((point) => point.x >= 0 && point.x <= 1);
	if (along.length < 2) return start;
	const error = (bezier) => along.reduce((sum, point) => sum + (easeAt(bezier, point.x) - point.y) ** 2, 0);
	const outside = ([, y1, , y2]) => Math.max(0, y1 - 1, -y1) + Math.max(0, y2 - 1, -y2);
	const score = (bezier) => error(bezier) + 0.002 * outside(bezier);
	return [start, ...FIT_STARTS]
		.map((from) => descend(from, error))
		.reduce((best, next) => (score(next) < score(best) ? next : best));
};

/** One fit, from one curve: each number nudged while the curve comes closer. */
const descend = (start, error) => {
	let best = [...start];
	let bestError = error(best);
	for (let step = 0.25; step > 0.002; step /= 2) {
		for (let improved = true; improved; ) {
			improved = false;
			for (let index = 0; index < 4; index += 1) {
				for (const sign of [1, -1]) {
					const next = [...best];
					next[index] = index % 2 === 0 ? Math.min(Math.max(next[index] + sign * step, 0), 1) : Math.min(Math.max(next[index] + sign * step, -1), 2.5);
					const nextError = error(next);
					if (nextError < bestError - 1e-9) {
						best = next;
						bestError = nextError;
						improved = true;
					}
				}
			}
		}
	}
	return best.map((number) => Math.round(number * 100) / 100);
};

/** The easing an animation moves by: its own, or for two keyframes the first's (CSS puts it on the keyframes). */
export const easingOf = (animation) => {
	if (animation.easing && animation.easing !== "linear") return animation.easing;
	const keyframes = animation.keyframes ?? [];
	if (keyframes.length === 2 && keyframes[0].easing) return keyframes[0].easing;
	const easings = [...new Set(keyframes.slice(0, -1).map((frame) => frame.easing).filter(Boolean))];
	return easings.length === 1 ? easings[0] : "linear";
};

// --- How an animation moved, as one number going from where it starts to where it ends ----------------------------

const CHANNEL_SCALE = { 1: 40, 2: 40, 3: 0.2, 4: 20, 5: 0.5, 6: 40, 7: 40, 8: 40, 9: 40, 10: 0.2 };
const CHANNEL_NAME = { 1: "translateX", 2: "translateY", 3: "scale", 4: "rotate", 5: "opacity", 6: "left edge", 7: "top edge", 8: "width", 9: "height", 10: "scaleY" };

const ANGLES = { deg: 1, turn: 360, rad: 180 / Math.PI, grad: 0.9 };
const pxOf = (part) => (/^-?\d*\.?\d+(px)?$/.test(String(part ?? "0").trim()) ? parseFloat(part ?? "0") : NaN);
const factorOf = (part) => {
	const text = String(part ?? "1").trim();
	if (/^-?\d*\.?\d+%$/.test(text)) return parseFloat(text) / 100;
	return /^-?\d*\.?\d+$/.test(text) ? parseFloat(text) : NaN;
};
const degreesOf = (part) => {
	const match = /^(-?\d*\.?\d+)(deg|turn|rad|grad)?$/.exec(String(part ?? "0").trim());
	return match ? parseFloat(match[1]) * ANGLES[match[2] ?? "deg"] : NaN;
};
const isSet = (value) => value !== undefined && String(value).trim() !== "none";

/**
 * A value of a keyframe for one channel, where it's simple to read (px, a number, degrees); null where it isn't. The
 * translate, rotate and scale properties are read as well as transform, in the order the browser applies them.
 */
const keyframeValue = (props, index) => {
	if (!props) return null;
	if (index === 5) return props.opacity !== undefined && Number.isFinite(Number(props.opacity)) ? Number(props.opacity) : null;
	if (index === 8 || index === 9) {
		const size = pxOf(props[index === 8 ? "width" : "height"] ?? "x");
		return Number.isFinite(size) ? size : null;
	}
	if (![1, 2, 3, 4, 10].includes(index)) return null;
	const { transform, translate, rotate, scale } = props;
	if (transform === undefined && translate === undefined && rotate === undefined && scale === undefined) return null;
	const value = { 1: 0, 2: 0, 3: 1, 4: 0, 10: 1 };
	if (isSet(translate)) {
		const [x, y = "0"] = String(translate).trim().split(/\s+/);
		value[1] += pxOf(x);
		value[2] += pxOf(y);
	}
	if (isSet(rotate)) {
		const parts = String(rotate).trim().split(/\s+/);
		// Turned in the page's plane: a bare angle, or about z.
		value[4] = parts.length === 1 || parts[0] === "z" || (parts.length === 4 && Number(parts[0]) === 0 && Number(parts[1]) === 0) ? value[4] + degreesOf(parts.at(-1)) : NaN;
	}
	if (isSet(scale)) {
		const [x, y = x] = String(scale).trim().split(/\s+/);
		value[3] *= factorOf(x);
		value[10] *= factorOf(y);
	}
	if (isSet(transform)) {
		for (const [, name, args] of String(transform).matchAll(/([a-zA-Z0-9]+)\(([^)]*)\)/g)) {
			const parts = args.split(",").map((part) => part.trim());
			if (name === "translateX") value[1] += pxOf(parts[0]);
			else if (name === "translateY") value[2] += pxOf(parts[0]);
			else if (name === "translate" || name === "translate3d") {
				value[1] += pxOf(parts[0]);
				value[2] += pxOf(parts[1]);
			} else if (name === "scale" || name === "scale3d") {
				value[3] *= factorOf(parts[0]);
				value[10] *= factorOf(parts[1] ?? parts[0]);
			} else if (name === "scaleX") value[3] *= factorOf(parts[0]);
			else if (name === "scaleY") value[10] *= factorOf(parts[0]);
			else if (name === "rotate" || name === "rotateZ") value[4] += degreesOf(parts[0]);
			else if (name !== "translateZ" && name !== "scaleZ") return null;
		}
	}
	return Number.isFinite(value[index]) ? value[index] : null;
};

/**
 * How an animation is made to move, worked out from its keyframes and easings rather than its frames: for each share
 * of its time, the share of the way along the channel. Exact where the frames came too seldom (a busy page, a
 * headless browser) to catch a peak. Null where a keyframe or an easing can't be read.
 */
const designedShares = (animation, index, start, end) => {
	const keyframes = animation.keyframes ?? [];
	if (keyframes.length < 2 || end === start) return null;
	const values = keyframes.map((frame) => keyframeValue(frame.props, index));
	if (values.some((value) => value === null)) return null;
	const overall = bezierOf(animation.easing || "linear");
	const segments = keyframes.slice(0, -1).map((frame) => bezierOf(frame.easing || "linear"));
	if (!overall || segments.some((segment) => !segment)) return null;
	const shares = [];
	for (let step = 0; step <= 200; step += 1) {
		const x = step / 200;
		const progress = easeAt(overall, x);
		// The keyframe stretch it's in; past either end (an overshooting easing), the first or the last.
		let at = keyframes.findIndex((frame, i) => i < keyframes.length - 1 && progress <= keyframes[i + 1].offset);
		if (at < 0) at = keyframes.length - 2;
		const span = keyframes[at + 1].offset - keyframes[at].offset || 1;
		const local = (progress - keyframes[at].offset) / span;
		const eased = local >= 0 && local <= 1 ? easeAt(segments[at], local) : local;
		const value = values[at] + (values[at + 1] - values[at]) * eased;
		shares.push((value - start) / (end - start));
	}
	return shares;
};

/** The frames of an element within a stretch, and those just either side. */
const framesWithin = (samples, from, to) => {
	const all = samples ?? [];
	let first = all.findIndex(([t]) => t >= from - 1);
	let last = all.findLastIndex(([t]) => t <= to + 1);
	if (first < 0 || last < first) return [];
	while (first > 0 && from - all[first - 1][0] < 40) first -= 1;
	while (last < all.length - 1 && all[last + 1][0] - to < 40) last += 1;
	return all.slice(first, last + 1);
};

/** The most frames the recorder keeps of one element: one with as many may have moved on past them. */
const MOST_SAMPLES = 900;

/** The channels a motion is measured on: what a transform and opacity move first, where the box is and its size after. */
const VALUE_CHANNELS = [1, 2, 3, 10, 4, 5];
const BOX_CHANNELS = [6, 7, 8, 9];

/** What an animation sets, in words: "background-color, color". */
const propsWords = (animation) => {
	const props = [...propsOf(animation)];
	return props.length > 3 ? `${props.slice(0, 3).join(", ")} and more` : props.join(", ");
};

/**
 * How an animation actually moved, or why that can't be said. `motion` is the channel that moved most (translateY,
 * scale, opacity…), its points ([share of time, share of the way]), and how far it went past its end (overshoot)
 * or back before its start (wind-up), as shares of the way. Else `still` (measured, and it didn't move), `none`
 * (what it animates, a colour, moves nothing measured) or `unmeasured` (why not).
 */
export const measureMotion = (trace, animation) => {
	if (animation.scroll) return { unmeasured: "it follows the scroll, not time" };
	const element = (trace.elements ?? []).find((one) => one.id === animation.element) ?? null;
	const channels = new Set(channelsOn(animation, element).map((channel) => channel.index));
	if (!channels.size) return { none: `it animates ${propsWords(animation)}, which doesn't move it` };
	const stop = animation.end ?? trace.duration;
	const begins = Math.min(beginsAt(animation), stop);
	if (stop - begins <= 0) return { unmeasured: "it didn't play in the recording" };
	// One on its ::before or ::after moves that, and the frames are of the element: they don't say how it moved.
	const pseudo = animation.pseudo ?? null;
	const frames = element && !pseudo ? framesWithin(element.samples, begins, stop) : [];
	const measured = frames.length >= 2;
	const keyframes = animation.keyframes ?? [];
	const choose = (indexes, { fromKeys }) => {
		let best = null;
		for (const index of indexes) {
			if (!channels.has(index)) continue;
			const fromKey = fromKeys ? keyframeValue(keyframes[0]?.props, index) : null;
			const toKey = fromKeys ? keyframeValue(keyframes.at(-1)?.props, index) : null;
			const framed = measured && frames[0][index] !== undefined;
			if (!framed && (fromKey === null || toKey === null)) continue;
			const start = fromKey ?? frames[0][index];
			const end = toKey ?? frames.at(-1)[index];
			const travel = Math.abs(end - start) / CHANNEL_SCALE[index];
			// Opacity only when nothing else moved: it's held between 0 and 1, so it never shows an overshoot.
			if (index === 5 && best) continue;
			if (travel > 0.02 && (!best || travel > best.travel)) best = { index, start, end, travel, keyed: fromKey !== null && toKey !== null };
		}
		return best;
	};
	// Where its box is and how big, when no transform moved it: from the frames, which follow the layout.
	const best = choose(VALUE_CHANNELS, { fromKeys: true }) ?? (measured ? choose(BOX_CHANNELS, { fromKeys: false }) : null);
	const unread = pseudo ? `what it moves is its ${pseudo}, which isn't measured frame by frame` : "";
	if (!best) {
		if (measured) return { still: true };
		if (pseudo) return { unmeasured: `${unread}, and its keyframes can't be read` };
		if (!element) return { unmeasured: animation.element ? "its element isn't in the recording" : "its element's frames weren't kept: the recording hit its limit of elements" };
		const cut = element.samples.length >= MOST_SAMPLES || (trace.dropped?.samples ?? 0) > 0;
		// Measured before it began and not again: it held still, unless the recording ran out of room for its frames.
		if (element.samples.length && element.samples[0][0] <= begins + 50 && !cut) return { still: true };
		return { unmeasured: cut ? "its frames weren't kept: the recording hit its limit of frames" : "its frames weren't measured then" };
	}
	const { index, start, end, keyed } = best;
	const points = measured
		? frames
				.map((frame) => [(frame[0] - begins) / (stop - begins), (frame[index] - start) / (end - start)])
				.filter(([x, y]) => x >= -0.05 && x <= 1.1 && Number.isFinite(y))
				.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000])
		: [];
	const shares = points.map(([, y]) => y);
	const fromFrames = shares.length ? { overshoot: Math.max(0, Math.max(...shares) - 1), windup: Math.max(0, -Math.min(...shares)) } : null;
	// Made from its keyframes only where its start and end are theirs too: a box's frames take in its padding and
	// border, which a width in its keyframes doesn't, and the two read against each other make up a wind-up.
	const designed = keyed ? designedShares(animation, index, start, end) : null;
	if (!designed && !fromFrames) return { unmeasured: pseudo ? `${unread}, and its easing can't be read` : "its frames weren't measured then, and its keyframes or easing can't be read" };
	return {
		motion: {
			channel: CHANNEL_NAME[index],
			start,
			end,
			points,
			// From its keyframes and easing where they can be read: what it's made to do, however the frames fell.
			overshoot: designed ? Math.max(0, Math.max(...designed) - 1) : fromFrames.overshoot,
			windup: designed ? Math.max(0, -Math.min(...designed)) : fromFrames.windup,
			measured: fromFrames,
			designed: Boolean(designed),
			duration: stop - begins,
		},
	};
};

/** How an animation actually moved (see measureMotion); null when it didn't, or that can't be said. */
export const motionOf = (trace, animation) => measureMotion(trace, animation).motion ?? null;

/**
 * How far an animation went past its end, over all its runs: `value` (a share of the way), or `none` (what it
 * animates moves nothing measured), or `unmeasured` (why it can't be said).
 */
const overshootOf = (trace, animation) => {
	const results = runsOf(animation).map((run) => measureMotion(trace, run));
	// Measured as still is none past its end; not measured is never taken for that.
	const values = results.filter((one) => one.motion || one.still).map((one) => (one.still ? 0 : one.motion.overshoot));
	if (values.length) return { value: Math.max(...values) };
	if (results.every((one) => one.none)) return { none: results[0].none };
	return { unmeasured: results.find((one) => one.unmeasured)?.unmeasured ?? "its motion wasn't measured" };
};

const percent = (share) => `${Math.round(share * 100)}%`;

// --- Two recordings side by side -------------------------------------------------------------------------------------

/** What an animation is across recordings: its element's selector, its kind and its name, and which of those it is. */
const keysOf = (trace) => {
	const elements = new Map((trace.elements ?? []).map((element) => [element.id, element]));
	const seen = new Map();
	// What follows the scroll has no timing to compare.
	return (trace.animations ?? []).filter((animation) => !animation.scroll).map((animation) => {
		const element = elements.get(animation.element) ?? animation.target;
		const base = `${element?.selector ?? "?"}|${animation.kind}|${animation.name || animation.site?.fn || animation.site?.within || ""}`;
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		return { key: `${base}|${count}`, animation, element };
	});
};

/** An animation as a short name: the element and the animation, "the link "Book" "pop"". */
const shortName = ({ animation, element }) =>
	`${element?.name ?? "an element"} ${animation.kind === "css-transition" ? `(transition of ${animation.name})` : `"${animation.name || animation.site?.fn || animation.site?.within || "animation"}"`}`;

/**
 * What changed in the motion from one recording to another: each animation's timing, easing and overshoot, what's
 * new and what's gone, slow frames and layout shifts. Lines of words; none when nothing changed.
 */
export const diffTraces = (before, after) => {
	const lines = [];
	const was = new Map(keysOf(before).map((one) => [one.key, one]));
	const wasKeys = new Set(was.keys());
	const now = keysOf(after);
	for (const one of now) {
		const old = was.get(one.key);
		if (!old) continue;
		was.delete(one.key);
		const changes = [];
		const a = old.animation;
		const b = one.animation;
		if (Math.abs(a.duration - b.duration) >= 1) changes.push(`${trim(a.duration, 0)} → ${trim(b.duration, 0)} ms`);
		if (Math.abs((a.delay || 0) - (b.delay || 0)) >= 1) changes.push(`delay ${trim(a.delay || 0, 0)} → ${trim(b.delay || 0, 0)} ms`);
		if (easingOf(a) !== easingOf(b)) changes.push(`easing ${easingOf(a)} → ${easingOf(b)}`);
		if (a.iterations !== b.iterations) changes.push(`${a.iterations} → ${b.iterations} times`);
		const moveA = motionOf(before, a);
		const moveB = motionOf(after, b);
		if (moveA && moveB && Math.abs(moveA.overshoot - moveB.overshoot) >= 0.02) {
			changes.push(`overshoot ${moveA.overshoot >= 0.01 ? percent(moveA.overshoot) : "none"} → ${moveB.overshoot >= 0.01 ? percent(moveB.overshoot) : "none"}`);
		}
		if (changes.length) lines.push(`- ${shortName(one)}: ${changes.join("; ")}`);
	}
	for (const one of now) if (!wasKeys.has(one.key)) lines.push(`- new: ${shortName(one)}, ${timingWords(one.animation)}`);
	for (const old of was.values()) lines.push(`- gone: ${shortName(old)}`);
	const slow = (trace) => (trace.longFrames ?? []).length;
	const worst = (trace) => Math.max(0, ...(trace.longFrames ?? []).map((frame) => frame.duration));
	if (slow(before) !== slow(after)) lines.push(`- slow frames: ${slow(before)} → ${slow(after)}${slow(after) ? ` (the longest ${trim(worst(after), 0)} ms)` : ""}`);
	const shifted = (trace) => (trace.shifts ?? []).reduce((sum, shift) => sum + shift.value, 0);
	if (Math.abs(shifted(before) - shifted(after)) >= 0.005) lines.push(`- layout shift: ${trim(shifted(before), 3)} → ${trim(shifted(after), 3)}`);
	return lines;
};

// --- Checks: what a recording must keep to -------------------------------------------------------------------------

/** Whether a recorded element is the one a check names: by its selector, a simple selector (.cta, #hero, a.cta), or its words. */
export const elementMatches = (element, on) => {
	const text = String(on ?? "").trim();
	if (!element || !text) return false;
	if (element.selector === text || element.path === text) return true;
	const words = String(element.name ?? "").toLowerCase().includes(text.toLowerCase());
	const simple = /^([a-z][a-z0-9-]*)?((?:[.#][\w-]+)+)?$/i.exec(text);
	// A bare word is a tag (a, button) or words of the element ("Book").
	if (simple && simple[1] && !simple[2]) return element.tag === simple[1].toLowerCase() || words;
	if (simple && simple[2]) {
		if (simple[1] && element.tag !== simple[1].toLowerCase()) return false;
		for (const part of simple[2]?.match(/[.#][\w-]+/g) ?? []) {
			if (part[0] === "." && !(element.classes ?? []).includes(part.slice(1))) return false;
			if (part[0] === "#" && element.domId !== part.slice(1)) return false;
		}
		return true;
	}
	return words;
};

const percentOf = (value) => (typeof value === "string" && value.trim().endsWith("%") ? parseFloat(value) / 100 : Number(value) / 100);

/**
 * A recording checked against what its motion must keep to. Each check is about the animations on an element (`on`,
 * and `animation` for its name): maxOvershoot ("5%"), maxDuration / minDuration and maxDelay (ms), easing; or about
 * the page: maxFrame (the longest frame, ms), maxSlowFrames, maxShift. Answers whether all held, and a line for each.
 */
export const checkTrace = (trace, checks) => {
	const lines = [];
	let ok = true;
	const say = (held, words) => {
		if (!held) ok = false;
		lines.push(`${held ? "✓" : "✗"} ${words}`);
	};
	const elements = new Map((trace.elements ?? []).map((element) => [element.id, element]));
	for (const check of Array.isArray(checks) ? checks : []) {
		if (!check || typeof check !== "object") continue;
		if (check.on !== undefined) {
			const named = (animation) => !check.animation || [animation.name, animation.site?.fn, animation.site?.within].includes(check.animation);
			// An animation's element, or, one with no slot for its frames, as the recording named it.
			const elementOf = (animation) => elements.get(animation.element) ?? animation.target;
			const found = (trace.animations ?? []).filter((animation) => !animation.scroll && elementMatches(elementOf(animation), check.on) && named(animation));
			const what = `${check.on}${check.animation ? ` "${check.animation}"` : ""}`;
			if (!found.length) {
				say(false, `nothing animated on ${what}`);
				continue;
			}
			for (const animation of found) {
				const parts = [];
				let held = true;
				const limit = (value, max, words, isMax = true) => {
					const within = isMax ? value <= max + 1e-9 : value >= max - 1e-9;
					if (!within) held = false;
					parts.push(`${words} (${isMax ? "at most" : "at least"} ${trim(max, 0)} ms)`);
				};
				if (check.maxOvershoot !== undefined) {
					const max = percentOf(check.maxOvershoot);
					const over = overshootOf(trace, animation);
					// Not measured isn't none: it fails, saying why, rather than pass as 0%.
					if (over.unmeasured) {
						held = false;
						parts.push(`overshoot not measured (${over.unmeasured})`);
					} else if (over.none) parts.push(`no overshoot to measure (${over.none})`);
					else {
						if (over.value > max + 1e-9) held = false;
						parts.push(`overshoot ${percent(over.value)} (at most ${percent(max)})`);
					}
				}
				if (check.maxDuration !== undefined) limit(animation.duration, Number(check.maxDuration), `${trim(animation.duration, 0)} ms`);
				if (check.minDuration !== undefined) limit(animation.duration, Number(check.minDuration), `${trim(animation.duration, 0)} ms`, false);
				if (check.maxDelay !== undefined) {
					const delay = animation.delay || 0;
					if (delay > Number(check.maxDelay)) held = false;
					parts.push(`delay ${trim(delay, 0)} ms (at most ${trim(Number(check.maxDelay), 0)} ms)`);
				}
				if (check.easing !== undefined) {
					const easing = easingOf(animation);
					const same = easing === check.easing || JSON.stringify(bezierOf(easing)) === JSON.stringify(bezierOf(check.easing));
					if (!same) held = false;
					parts.push(`easing ${easing}${same ? "" : ` (should be ${check.easing})`}`);
				}
				say(held, `${shortName({ animation, element: elementOf(animation) })}: ${parts.join("; ") || "animates"}`);
			}
			continue;
		}
		// Slow frames from a moment on (`after`, ms): what loading the page costs can be left out.
		const frames = (trace.longFrames ?? []).filter((frame) => frame.at >= (Number(check.after) || 0));
		const after = Number(check.after) ? ` after ${sec(Number(check.after))}` : "";
		if (check.maxFrame !== undefined) {
			const longest = Math.max(0, ...frames.map((frame) => frame.duration));
			say(longest <= Number(check.maxFrame), `the longest frame${after}: ${longest ? `${trim(longest, 0)} ms` : "none over 50 ms"} (at most ${trim(Number(check.maxFrame), 0)} ms)`);
		}
		if (check.maxSlowFrames !== undefined) {
			const count = frames.length;
			say(count <= Number(check.maxSlowFrames), `${plural(count, "slow frame")}${after} (at most ${Number(check.maxSlowFrames)})`);
		}
		if (check.maxShift !== undefined) {
			const shifted = (trace.shifts ?? []).reduce((sum, shift) => sum + shift.value, 0);
			say(shifted <= Number(check.maxShift) + 1e-9, `layout shift ${trim(shifted, 3)} (at most ${Number(check.maxShift)})`);
		}
	}
	if (!lines.length) say(false, "no checks to run: give each an `on` (and limits), or maxFrame, maxSlowFrames, maxShift");
	return { ok, lines };
};

/** The same animation in another recording (its element's selector, kind, name and which of those it is), or null. */
export const sameAnimationIn = (other, trace, animation) => {
	const mine = keysOf(trace).find((one) => one.animation === animation);
	return mine ? (keysOf(other).find((one) => one.key === mine.key)?.animation ?? null) : null;
};
