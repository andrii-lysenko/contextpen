/**
 * Timelines: an edit as tracks of timed items (shots, narration, music, overlays), so a mark on a video says what
 * it covers and Claude can point at an item by its id.
 *
 * ContextPen's own format is a `*.timeline.json` beside the render:
 *
 *   {
 *     "contextpen": "timeline/1",
 *     "title": "Launch film · v2",
 *     "media": "v2.mp4",                       // the render, relative to this file
 *     "tracks": [
 *       { "id": "shots", "label": "Shots", "kind": "video",
 *         "items": [{ "id": "s09", "start": 20.3, "end": 25.1, "label": "v-kitchen9",
 *                     "source": "../takes/v-kitchen9.mp4", "in": 3.2, "detail": "Prompt: …" }] },
 *       { "id": "voice", "label": "Narrator", "kind": "speech",
 *         "items": [{ "id": "n06", "start": 20.35, "end": 25.23, "text": "Starting a business used to mean…" }] }
 *     ]
 *   }
 *
 * Times are seconds from the start of the media. Track kinds: video, speech, audio, graphics, captions, markers.
 * An item has an id unique in the timeline, start and end, and any of: label (a few words), text (words spoken
 * or shown), detail (a longer note, such as the prompt that made a shot), source (a file, relative to the
 * timeline) and in (where in the source it starts), speed, gain.
 *
 * Other formats come in through adapters. The one here reads the video kit's projects (edit/<name>.edl.json) the
 * way its studio does.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

const KINDS = ["video", "speech", "audio", "graphics", "captions", "markers"];
const MAX_ITEMS = 2_000;

const readJson = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
};

const words = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const seconds = (value) => (Number.isFinite(Number(value)) ? Math.round(Math.max(0, Number(value)) * 1000) / 1000 : null);

/** A timeline as ContextPen keeps it: checked, items sorted, ids unique, nothing it doesn't know. */
export const normalizeTimeline = (raw, { title } = {}) => {
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.tracks)) throw new Error("A timeline has tracks.");
	const seen = new Set();
	let count = 0;
	const tracks = raw.tracks
		.filter((track) => track && Array.isArray(track.items))
		.map((track, index) => {
			const id = words(track.id, 40) ?? `track${index + 1}`;
			const items = [];
			for (const item of track.items) {
				if (count >= MAX_ITEMS) break;
				const start = seconds(item?.start);
				if (start === null) continue;
				const end = Math.max(start, seconds(item.end) ?? start);
				const given = words(item.id, 40) ?? `${id}-${items.length + 1}`;
				let itemId = given;
				for (let copy = 2; seen.has(itemId); copy += 1) itemId = `${given}.${copy}`;
				seen.add(itemId);
				items.push({
					id: itemId,
					start,
					end,
					label: words(item.label, 80),
					text: words(item.text, 600),
					detail: words(item.detail, 1200),
					source: words(item.source, 400),
					in: seconds(item.in) ?? undefined,
					speed: Number.isFinite(Number(item.speed)) && Number(item.speed) !== 1 ? Number(item.speed) : undefined,
					gain: Number.isFinite(Number(item.gain)) && Number(item.gain) !== 1 ? Number(item.gain) : undefined,
				});
				count += 1;
			}
			items.sort((a, b) => a.start - b.start);
			return { id, label: words(track.label, 40) ?? id, kind: KINDS.includes(track.kind) ? track.kind : "audio", items };
		})
		.filter((track) => track.items.length > 0);
	return { contextpen: "timeline/1", title: words(raw.title, 140) ?? title ?? "Timeline", media: words(raw.media, 400), tracks };
};

// --- The video kit: edit/<name>.edl.json in a project folder ------------------------------------------------

/** A video-kit edit file, recognised by where it lives: <project>/edit/<name>.edl.json. */
export const isVideoKitEdit = (file) => file.endsWith(".edl.json") && basename(dirname(file)) === "edit";

const probeLength = (file) =>
	new Promise((resolveLength) => {
		const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		let out = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.on("error", () => resolveLength(null));
		child.on("close", () => resolveLength(Number(out.trim()) || null));
	});

/** The kit's rules: shots end to end, and "s13+0.2" as a time after shot s13 starts. */
const layout = (edl) => {
	let at = 0;
	for (const segment of edl.segments) {
		segment.at = at;
		at += segment.dur;
	}
	const byId = Object.fromEntries(edl.segments.map((segment) => [segment.id, segment]));
	const time = (value) => {
		if (typeof value === "number") return value;
		const match = /^([a-z]+\d*[a-z]?)([+-][\d.]+)?$/.exec(String(value));
		if (!match || !byId[match[1]]) throw new Error(`Unknown time ${value}`);
		return byId[match[1]].at + Number(match[2] ?? 0);
	};
	return { total: at, time };
};

/** The generation job behind a take or a clip: jobs/<name>.json, or the job it was derived from. */
const jobOf = (dir, name) => {
	for (let current = name; current; current = current.includes("-") ? current.slice(0, current.lastIndexOf("-")) : "") {
		const job = readJson(join(dir, "jobs", `${current}.json`));
		if (job) return job;
	}
	return null;
};

const soundTrackOf = (dir, event) => {
	if (event.music) return "music";
	const job = readJson(join(dir, "jobs", `${event.clip}.json`));
	if (job?.voice_id) return "voice";
	if (existsSync(join(dir, "takes", `${event.clip}.mp4`)) || jobOf(dir, event.clip)?.model?.includes("/")) return "take";
	return "fx";
};

/** A video-kit edit as a ContextPen timeline: its shots, overlays, narrator, music, take sound and effects. */
export const videoKitTimeline = async (file) => {
	const edl = readJson(file);
	if (!edl?.segments) throw new Error(`${file} isn't an edit: it has no segments.`);
	const dir = resolve(dirname(file), "..");
	const name = basename(file, ".edl.json");
	const { total, time } = layout(edl);
	const fromHere = (path) => relative(dirname(file), join(dir, path));
	const shots = [];
	const overlays = [];
	for (const segment of edl.segments) {
		const take = segment.src ? basename(segment.src, extname(segment.src)) : null;
		const job = take ? jobOf(dir, take) : null;
		shots.push({
			id: segment.id,
			start: segment.at,
			end: segment.at + segment.dur,
			label: take ?? segment.kind,
			source: segment.src ? fromHere(segment.src) : undefined,
			in: segment.in ?? 0,
			speed: segment.speed,
			detail: job?.prompt ? `${job.model ? `${job.model}. ` : ""}Prompt: ${job.prompt}` : undefined,
		});
		if (segment.over) {
			const frames = (() => {
				try {
					return readdirSync(join(dir, "edit/seq", segment.over.seq)).filter((entry) => entry.endsWith(".png")).length;
				} catch {
					return 0;
				}
			})();
			const at = segment.at + (segment.over.at ?? 0);
			overlays.push({
				id: `${segment.id}.over`,
				start: at,
				end: at + Math.min(frames / 24 || segment.dur, segment.dur - (segment.over.at ?? 0)),
				label: segment.over.seq,
				detail: `The ${segment.over.seq} overlay over shot ${segment.id}.`,
			});
		}
	}
	const sound = { voice: [], music: [], take: [], fx: [] };
	const events = edl.sound ?? [];
	const audioOf = (event) => join(dir, "audio/veo", `${event.clip}.wav`);
	// Each clip's length from its file, all at once: one probe at a time made a long edit slow to open.
	const files = [...new Set(events.map(audioOf))].filter((path) => existsSync(path));
	const lengths = new Map(await Promise.all(files.map(async (path) => [path, await probeLength(path)])));
	for (const event of events) {
		const track = soundTrackOf(dir, event);
		const length = lengths.get(audioOf(event)) ?? null;
		// What's left of the clip after `from`, when its file says; otherwise the edit's own length for it.
		const left = length === null ? Infinity : Math.max(0, length - (event.from ?? 0));
		const start = time(event.at);
		const end = event.loopUntil ? time(event.loopUntil) : start + Math.min(left, event.dur ?? (Number.isFinite(left) ? left : 1));
		const job = track === "voice" || track === "fx" ? readJson(join(dir, "jobs", `${event.clip}.json`)) : null;
		// A take's own sound is named for the shot it plays under (s09.sound), as a take can be cut in twice.
		const shot = track === "take" ? /^([a-z]+\d*[a-z]?)(?:[+-][\d.]+)?$/.exec(String(event.at))?.[1] : undefined;
		const id = shot ? `${shot}.sound` : event.clip;
		sound[track].push({ id, start, end, label: event.clip, text: job?.text ?? undefined, gain: event.gain });
	}
	return normalizeTimeline(
		{
			title: `${edl.name ?? basename(dir)} · ${name}`,
			media: `${name}.mp4`,
			tracks: [
				{ id: "shots", label: "Shots", kind: "video", items: shots },
				{ id: "overlays", label: "Overlays", kind: "graphics", items: overlays },
				{ id: "voice", label: "Narrator", kind: "speech", items: sound.voice },
				{ id: "music", label: "Music", kind: "audio", items: sound.music },
				{ id: "take", label: "Take sound", kind: "audio", items: sound.take },
				{ id: "fx", label: "Effects", kind: "audio", items: sound.fx },
			],
		},
		{ title: name }
	);
};

const cache = new Map();

/** A board's timeline, read fresh when its file changes: ContextPen's own format, or an edit through its adapter. */
export const loadTimeline = async (source) => {
	const stamp = statSync(source.path).mtimeMs;
	const cached = cache.get(source.path);
	if (cached && cached.stamp === stamp) return cached.timeline;
	const timeline =
		source.kind === "video-kit" ? await videoKitTimeline(source.path) : normalizeTimeline(readJson(source.path), { title: basename(source.path) });
	cache.set(source.path, { stamp, timeline });
	return timeline;
};

/** Where a timeline's media is: next to the timeline file, unless it names another place. */
export const timelineMedia = (source, timeline) => {
	if (!timeline.media) throw new Error("The timeline doesn't say which media it's for (\"media\").");
	return resolve(dirname(source.path), timeline.media);
};
