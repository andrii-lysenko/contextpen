/**
 * Filming a page's canvases while its motion is recorded. What's drawn inside a <canvas> (a three.js scene, a game, a
 * chart) isn't in the page's layout, so the recorder can't read it: its pictures are kept instead. Each canvas in sight
 * is filmed by the browser's own encoder (canvas.captureStream and MediaRecorder), so filming doesn't slow the page
 * whose motion is being measured.
 *
 * And pictures from a film, for Claude to look at: a strip of frames around a moment (or across a stretch), cut to what
 * a mark covers, each frame with its time on it; or a sheet of the whole film.
 */

/** Most canvases filmed in one recording, and the least size worth filming (CSS pixels). */
const MOST = 3;
const LEAST = { width: 120, height: 80 };
/** Frames a second: as smooth as the page draws (most draw at 60). */
const FPS = 60;
/** How many bits a second for a canvas this many pixels: enough that smoke and noise don't turn to blocks. */
const bitsFor = (pixels) => Math.round(Math.min(40_000_000, Math.max(6_000_000, pixels * FPS * 0.1)));
/**
 * What the browser can encode, best first. WebM keeps a canvas's transparency (smoke, stars or particles over the
 * page); H.264 would turn it black. Of H.264, avc3 first: it carries how its frames are encoded inside the stream, so a
 * film stays readable when its canvas changes size; avc1 (what a bare video/mp4 is) says it once, at the start.
 */
const TYPES = ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm", "video/mp4;codecs=avc3", "video/mp4;codecs=avc1", "video/mp4"];
/** For a canvas with nothing see-through: H.264, which the hardware encodes (and decodes), sharper for less. */
const OPAQUE_TYPES = ["video/mp4;codecs=avc3", "video/mp4;codecs=avc1", "video/mp4"];
/** A film whose frames can't change size: past a change, they can't be read back. */
const fixedSize = (type) => /^video\/mp4/.test(type) && !/avc3|vp0?9|av01|hev1/.test(type);
/** How long a recorder has to give its last frames when it stops, before the film is kept as it is. */
const STOP_MS = 3000;
/** A strip's frames: how many, and how far apart around a moment. */
export const STRIP = { count: 8, every: 100 };

const round = (value) => Math.round(value * 10) / 10;
const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
const sec = (ms) => `${(Math.max(0, ms) / 1000).toFixed(2)} s`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves when `name` fires on `target` (to true), or, to false, when it fails (its "error") or after `ms`, whichever
 * is first. A video that can't be read fails at once, rather than costing the whole wait.
 */
const once = (target, name, ms) =>
	new Promise((resolve) => {
		const done = (value) => {
			clearTimeout(timer);
			target.removeEventListener(name, fired);
			target.removeEventListener("error", failed);
			resolve(value);
		};
		const fired = () => done(true);
		const failed = () => done(false);
		const timer = setTimeout(() => done(false), ms);
		target.addEventListener(name, fired, { once: true });
		target.addEventListener("error", failed, { once: true });
	});

/**
 * Stops a recorder, and resolves once its last frames are in: at its "stop", at once when it stopped already (its
 * stream ended, or it was stopped before), on an error, or after a while, whichever is first.
 */
const stopRecorder = (recorder, ms = STOP_MS) =>
	new Promise((resolve) => {
		// Stopped already: its last frames, if still on their way, come in a task of their own, before this one's.
		if (recorder.state === "inactive") return setTimeout(resolve, 0);
		const done = () => {
			clearTimeout(timer);
			recorder.removeEventListener("stop", done);
			recorder.removeEventListener("error", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		recorder.addEventListener("stop", done);
		recorder.addEventListener("error", done);
		try {
			recorder.stop();
		} catch {
			done();
		}
	});

const typeOf = () => {
	if (typeof MediaRecorder === "undefined") return null;
	return TYPES.find((type) => MediaRecorder.isTypeSupported?.(type)) ?? "";
};
const opaqueTypeOf = () => (typeof MediaRecorder === "undefined" ? null : (OPAQUE_TYPES.find((type) => MediaRecorder.isTypeSupported?.(type)) ?? null));

/** A recorder for a canvas's stream: a whole frame every half second, so scrubbing decodes little to reach a moment. */
const recorderFor = (stream, type, pixels) =>
	new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: bitsFor(pixels), videoKeyFrameIntervalDuration: 500 });

/**
 * Whether a canvas's picture has nothing see-through in it, from its first frame on the stream (a WebGL canvas made
 * with alpha often draws opaque all the same).
 */
const looksOpaque = (stream) =>
	new Promise((resolve) => {
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.srcObject = stream;
		let answered = false;
		const answer = (value) => {
			if (answered) return;
			answered = true;
			video.pause();
			video.srcObject = null;
			resolve(value);
		};
		const read = () => {
			try {
				const probe = document.createElement("canvas");
				probe.width = 64;
				probe.height = 64;
				const context = probe.getContext("2d", { willReadFrequently: true });
				context.drawImage(video, 0, 0, 64, 64);
				const data = context.getImageData(0, 0, 64, 64).data;
				for (let index = 3; index < data.length; index += 4) if (data[index] < 250) return answer(false);
				answer(true);
			} catch {
				answer(false);
			}
		};
		video.addEventListener("loadeddata", () => setTimeout(read, 60), { once: true });
		video.play().catch(() => {});
		setTimeout(() => answer(false), 1500);
	});

/**
 * Films the page's canvases in sight while a recording runs. `isOurs` says what's the kit's own; `describe` names an
 * element as the kit does ({ human, selector }).
 */
export const createCanvasFilm = ({ isOurs, describe }) => {
	let session = null;

	const inSight = (canvas) => {
		const box = canvas.getBoundingClientRect();
		return (
			box.width >= LEAST.width &&
			box.height >= LEAST.height &&
			box.bottom > 0 &&
			box.right > 0 &&
			box.top < innerHeight &&
			box.left < innerWidth &&
			getComputedStyle(canvas).visibility !== "hidden"
		);
	};

	const film = (canvas) => {
		if (session.films.size >= MOST || session.films.has(canvas) || session.refused.has(canvas)) return;
		if (isOurs(canvas) || typeof canvas.captureStream !== "function" || !inSight(canvas)) return;
		const type = typeOf();
		if (type === null) return;
		let stream;
		let recorder;
		try {
			// A canvas drawn from another site's pictures can't be read, so it can't be filmed either.
			stream = canvas.captureStream(FPS);
			const track = stream.getVideoTracks()[0];
			if (track && "contentHint" in track) track.contentHint = "detail";
			recorder = recorderFor(stream, type, canvas.width * canvas.height);
		} catch {
			for (const track of stream?.getTracks() ?? []) track.stop();
			session.refused.add(canvas);
			return;
		}
		const named = describe(canvas);
		const box = canvas.getBoundingClientRect();
		const entry = {
			id: `c${session.films.size + 1}`,
			kind: "canvas",
			canvas,
			name: named.human,
			selector: named.selector,
			// The kit's own selector for it, where it gives one: a mark drawn on the canvas, or a three.js scene, names it so.
			...(named.path && named.path !== named.selector ? { path: named.path } : {}),
			width: round(box.width),
			height: round(box.height),
			pixels: { width: canvas.width, height: canvas.height },
			type: recorder.mimeType || type || "video/webm",
			startAt: round(performance.now() - session.t0),
			chunks: [],
			recorder,
			stream,
		};
		recorder.ondataavailable = (event) => {
			if (event.data?.size) entry.chunks.push(event.data);
		};
		recorder.start(1000);
		session.films.set(canvas, entry);
		const current = session;
		keepSize(entry, current);
		// Filmed as WebM at once (it keeps what's see-through); with nothing see-through, it goes on in H.264.
		const opaque = opaqueTypeOf();
		if (!opaque || type.startsWith("video/mp4")) return;
		looksOpaque(stream).then((isOpaque) => {
			if (!isOpaque || session !== current || current.films.get(canvas) !== entry || entry.ending) return;
			let next;
			try {
				next = recorderFor(stream, opaque, canvas.width * canvas.height);
			} catch {
				return;
			}
			const before = entry.recorder;
			before.ondataavailable = null;
			try {
				before.stop();
			} catch {
				// Stopped already.
			}
			entry.chunks = [];
			entry.recorder = next;
			entry.type = next.mimeType || opaque;
			entry.startAt = round(performance.now() - current.t0);
			entry.pixels = { width: canvas.width, height: canvas.height };
			next.ondataavailable = (event) => {
				if (event.data?.size) entry.chunks.push(event.data);
			};
			next.start(1000);
			keepSize(entry, current);
		});
	};

	/**
	 * A film that can't change size (H.264 as avc1) ends where its canvas changes size: its frames up to then are kept,
	 * readable, and it says when it ended.
	 */
	const keepSize = (entry, current) => {
		entry.sizeWatch?.disconnect();
		entry.sizeWatch = null;
		if (!fixedSize(entry.type) || typeof MutationObserver === "undefined") return;
		const { canvas } = entry;
		const watch = new MutationObserver(() => {
			if (canvas.width === entry.pixels.width && canvas.height === entry.pixels.height) return;
			watch.disconnect();
			entry.sizeWatch = null;
			if (session !== current || entry.ending) return;
			entry.endAt = round(performance.now() - current.t0);
			entry.ending = stopRecorder(entry.recorder).then(() => {
				for (const track of entry.stream.getTracks()) track.stop();
			});
		});
		watch.observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });
		entry.sizeWatch = watch;
	};

	const look = () => {
		if (!session) return;
		for (const canvas of document.querySelectorAll("canvas")) film(canvas);
	};

	/** Starts filming: `t0` is the recording's start (performance.now()), so a film's times are the recording's. */
	const start = ({ t0 }) => {
		if (session) return;
		session = { t0, films: new Map(), refused: new WeakSet() };
		look();
		// A canvas the page makes later (a scene that loads, a chart that opens) is filmed once it's in sight.
		session.timer = setInterval(look, 500);
	};

	/**
	 * Stops; resolves to the films that have pictures: their place, size and times, and the file (`blob`). A recorder
	 * that stopped by itself (its canvas gone, its stream ended) or won't say it stopped doesn't hold the others up.
	 */
	const stop = async () => {
		if (!session) return [];
		const done = session;
		session = null;
		clearInterval(done.timer);
		const endAt = round(performance.now() - done.t0);
		const films = await Promise.all(
			[...done.films.values()].map(async (entry) => {
				entry.sizeWatch?.disconnect();
				await (entry.ending ?? stopRecorder(entry.recorder));
				for (const track of entry.stream.getTracks()) track.stop();
				const blob = new Blob(entry.chunks, { type: entry.type });
				const { chunks: _chunks, recorder: _recorder, stream: _stream, sizeWatch: _sizeWatch, ending: _ending, ...kept } = entry;
				return blob.size ? { ...kept, endAt: entry.endAt ?? endAt, blob } : null;
			})
		);
		return films.filter(Boolean);
	};

	return { start, stop, isFilming: () => Boolean(session) };
};

// --- Reading a film back ----------------------------------------------------------------------------------------------

/**
 * A film opened to read frames from: `seek(t)` shows the frame at a moment of the recording (ms), so `video` can be
 * drawn, and says whether it could (false where the film can't be read there, or took too long). A film begins at
 * `startAt` of the recording. Null for one that can't be opened.
 */
export const openFilm = async (url, startAt = 0) => {
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.src = url;
	const close = () => {
		video.removeAttribute("src");
		video.load();
	};
	if (!(await once(video, "loadedmetadata", 8000))) {
		close();
		return null;
	}
	// A file from MediaRecorder may not say how long it is: a seek far on makes the browser work it out.
	if (!Number.isFinite(video.duration)) {
		video.currentTime = 1e7;
		await once(video, "seeked", 4000);
	}
	const length = Number.isFinite(video.duration) ? video.duration : 0;
	const seek = async (t) => {
		// Broken past some frame (it can't be read on from there): no seek answers, so none is waited for.
		if (video.error) return false;
		const target = clamp((t - startAt) / 1000, 0, Math.max(0, length - 0.02));
		if (video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.002) return true;
		video.currentTime = target;
		return (await once(video, "seeked", 4000)) && !video.error;
	};
	// Unreadable from its first frame: there's nothing to show of it. Only slow to answer, it may read further on.
	if (!(await seek(startAt)) && video.error) {
		close();
		return null;
	}
	return { video, length: length * 1000, seek, close };
};

/**
 * Moments for a strip, in ms of the recording: around `at`, every `every` ms (the moment itself among them); or across
 * a stretch, `from` to `to`. Kept within what was filmed.
 */
export const stripTimes = ({ at = null, from = null, to = null, startAt, endAt, count = STRIP.count, every = STRIP.every }) => {
	const first = startAt;
	const last = Math.max(startAt, endAt - 1);
	if (at === null) {
		const low = clamp(from ?? first, first, last);
		const high = clamp(to ?? last, low, last);
		// A short stretch is shown every `every` ms from its middle; a long one, evenly across it.
		if (high - low < every * (count - 1)) return stripTimes({ at: (low + high) / 2, startAt, endAt, count, every });
		return Array.from({ length: count }, (_, index) => Math.round(low + ((high - low) * index) / (count - 1))).filter(
			(t, index, all) => index === 0 || t !== all[index - 1]
		);
	}
	const before = Math.floor((count - 1) / 2);
	let begin = at - before * every;
	begin = clamp(begin, first, Math.max(first, last - (count - 1) * every));
	return Array.from({ length: count }, (_, index) => Math.round(clamp(begin + index * every, first, last))).filter(
		(t, index, all) => index === 0 || t !== all[index - 1]
	);
};

/** What a strip shows of the frame: the marked part with room round it (fractions of the canvas), or all of it. */
export const cutOf = (region) => {
	if (!region || !(region.width > 0) || !(region.height > 0)) return { x: 0, y: 0, width: 1, height: 1 };
	const margin = Math.max(0.06, 0.4 * Math.max(region.width, region.height));
	const width = Math.min(1, Math.max(0.3, region.width + margin * 2));
	const height = Math.min(1, Math.max(0.3, region.height + margin * 2));
	const centerX = region.x + region.width / 2;
	const centerY = region.y + region.height / 2;
	return { x: clamp(centerX - width / 2, 0, 1 - width), y: clamp(centerY - height / 2, 0, 1 - height), width, height };
};

const PERSON = "rgba(37,99,235,.9)";

/** The person's stroke (points in fractions of the canvas) drawn on one frame of a strip. */
const drawStroke = (context, stroke, cut, cell) => {
	const at = (point) => ({ x: cell.x + ((point.x - cut.x) / cut.width) * cell.width, y: cell.y + ((point.y - cut.y) / cut.height) * cell.height });
	const points = stroke.points.map(at);
	if (!points.length) return;
	context.save();
	context.beginPath();
	context.rect(cell.x, cell.y, cell.width, cell.height);
	context.clip();
	context.strokeStyle = PERSON;
	context.lineWidth = 2.5;
	context.lineCap = "round";
	context.lineJoin = "round";
	context.beginPath();
	const a = points[0];
	const b = points.at(-1);
	if (stroke.tool === "box") context.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
	else if (stroke.tool === "arrow") {
		const angle = Math.atan2(b.y - a.y, b.x - a.x);
		context.moveTo(a.x, a.y);
		context.lineTo(b.x, b.y);
		for (const side of [-1, 1]) {
			context.moveTo(b.x, b.y);
			context.lineTo(b.x - 12 * Math.cos(angle + side * 0.45), b.y - 12 * Math.sin(angle + side * 0.45));
		}
	} else {
		points.forEach((point, index) => (index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y)));
	}
	context.stroke();
	context.restore();
};

/** Text cut to fit a width, with an ellipsis. */
const fit = (context, text, width) => {
	if (context.measureText(text).width <= width) return text;
	let kept = text;
	while (kept.length > 1 && context.measureText(`${kept}…`).width > width) kept = kept.slice(0, -1);
	return `${kept}…`;
};

/**
 * Frames of a film as one picture (a JPEG data URL), for Claude to look at: each frame cut to `cut` (fractions of the
 * canvas), its time on it, the one nearest `at` outlined, the person's stroke drawn on each, and a line on top saying
 * what it is. Small enough that Claude sees it whole (about 1,500 pixels across at most).
 */
export const filmPicture = async ({ url, startAt = 0, under = [], background = null, times, at = null, cut = null, stroke = null, title = "", note = "" }) => {
	if (!times?.length) return null;
	const film = await openFilm(url, startAt);
	if (!film) return null;
	// Films of canvases under this one (the lowest first), drawn under each frame where it lets them show.
	const layers = [];
	for (const one of under) {
		const opened = await openFilm(one.url, one.startAt ?? 0).catch(() => null);
		if (opened) layers.push(opened);
	}
	try {
		const { video } = film;
		const width = video.videoWidth;
		const height = video.videoHeight;
		if (!width || !height) return null;
		const part = cut ?? { x: 0, y: 0, width: 1, height: 1 };
		const aspect = (part.width * width) / (part.height * height);
		const columns = Math.min(4, times.length);
		const rows = Math.ceil(times.length / columns);
		const GAP = 6;
		const HEAD = note ? 58 : 36;
		const MAX_WIDTH = 1520;
		const MAX_CELL = 380;
		let cellWidth = Math.min(MAX_CELL, (MAX_WIDTH - GAP * (columns + 1)) / columns);
		let cellHeight = cellWidth / aspect;
		if (cellHeight > MAX_CELL) {
			cellHeight = MAX_CELL;
			cellWidth = cellHeight * aspect;
		}
		cellWidth = Math.max(40, Math.round(cellWidth));
		cellHeight = Math.max(30, Math.round(cellHeight));
		const out = document.createElement("canvas");
		out.width = columns * cellWidth + GAP * (columns + 1);
		out.height = HEAD + rows * cellHeight + GAP * (rows + 1);
		const context = out.getContext("2d");
		context.fillStyle = "#18181b";
		context.fillRect(0, 0, out.width, out.height);
		context.textBaseline = "middle";
		context.fillStyle = "#f4f4f5";
		context.font = "600 14px -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
		context.fillText(fit(context, title, out.width - 20), 10, 19);
		if (note) {
			context.fillStyle = "#9db8ff";
			context.font = "500 14px -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
			context.fillText(fit(context, `“${note}”`, out.width - 20), 10, 42);
		}
		const nearest = at === null ? -1 : times.reduce((best, t, index) => (Math.abs(t - at) < Math.abs(times[best] - at) ? index : best), 0);
		/** A frame of a film at its own size, cut as the strip is: a film's frames may change size as it goes. */
		const drawFrame = (source, cell) => {
			const frameWidth = source.videoWidth;
			const frameHeight = source.videoHeight;
			if (!frameWidth || !frameHeight) return;
			context.drawImage(source, part.x * frameWidth, part.y * frameHeight, part.width * frameWidth, part.height * frameHeight, cell.x, cell.y, cell.width, cell.height);
		};
		let broken = false;
		let shown = 0;
		for (const [index, t] of times.entries()) {
			// Past where the film breaks, no frame is waited for; one that can't be read is said so, not shown stale.
			const read = !broken && (await film.seek(t));
			if (video.error) broken = true;
			if (read) shown += 1;
			const cell = { x: GAP + (index % columns) * (cellWidth + GAP), y: HEAD + GAP + Math.floor(index / columns) * (cellHeight + GAP), width: cellWidth, height: cellHeight };
			if (!read) {
				context.fillStyle = "#27272a";
				context.fillRect(cell.x, cell.y, cell.width, cell.height);
				context.fillStyle = "#a1a1aa";
				context.font = "500 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
				context.textAlign = "center";
				context.fillText(fit(context, "This frame couldn't be read", cell.width - 12), cell.x + cell.width / 2, cell.y + cell.height / 2);
				context.textAlign = "start";
			} else {
				if (layers.length) {
					context.fillStyle = background ?? "#000";
					context.fillRect(cell.x, cell.y, cell.width, cell.height);
				}
				for (const layer of layers) if (await layer.seek(t)) drawFrame(layer.video, cell);
				drawFrame(video, cell);
				if (stroke) drawStroke(context, stroke, part, cell);
			}
			const label = sec(t);
			context.font = "600 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
			const labelWidth = context.measureText(label).width + 10;
			context.fillStyle = "rgba(0,0,0,.66)";
			context.fillRect(cell.x + 4, cell.y + cell.height - 22, labelWidth, 18);
			context.fillStyle = "#fff";
			context.fillText(label, cell.x + 9, cell.y + cell.height - 13);
			if (index === nearest) {
				context.strokeStyle = "#2563eb";
				context.lineWidth = 3;
				context.strokeRect(cell.x + 1.5, cell.y + 1.5, cell.width - 3, cell.height - 3);
			}
		}
		return shown ? out.toDataURL("image/jpeg", 0.86) : null;
	} finally {
		film.close();
		for (const layer of layers) layer.close();
		await sleep(0);
	}
};

/** A sheet of a whole film: evenly across it, every 0.5 s or so, 4 to 12 frames. */
export const sheetTimes = ({ startAt, endAt }) => {
	const length = Math.max(0, endAt - startAt);
	const count = clamp(Math.round(length / 500) + 1, 4, 12);
	return { times: stripTimes({ from: startAt, to: endAt, startAt, endAt, count, every: length / Math.max(1, count - 1) }), every: Math.round(length / Math.max(1, count - 1)) };
};
