import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { isVideoKitEdit, normalizeTimeline, timelineMedia, videoKitTimeline } from "../plugin/hub/timeline.mjs";

const DIR = mkdtempSync(join(tmpdir(), "contextpen-timeline-"));

after(() => rmSync(DIR, { recursive: true, force: true }));

const write = (path, value) => {
	const file = join(DIR, path);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
	return file;
};

test("a timeline keeps what it knows: items in order, ids unique, times in seconds", () => {
	const timeline = normalizeTimeline({
		title: "Cut 3",
		media: "cut3.mp4",
		tracks: [
			{
				id: "shots",
				label: "Shots",
				kind: "video",
				items: [
					{ id: "s02", start: 4, end: 9.12345, label: "pier", speed: 1 },
					{ id: "s01", start: 0, end: 4, label: "dawn", in: 2.5, secret: "dropped" },
					{ id: "s01", start: 9.2, end: 12 },
					{ start: "soon" },
					{ id: "s04", start: -3, end: -1 },
				],
			},
			{ label: "Empty", items: [] },
			{ label: "Other", kind: "hologram", items: [{ start: 1, end: 2 }] },
		],
	});
	assert.equal(timeline.contextpen, "timeline/1");
	assert.equal(timeline.title, "Cut 3");
	assert.deepEqual(
		timeline.tracks.map((track) => [track.id, track.kind]),
		[
			["shots", "video"],
			["track3", "audio"],
		],
		"empty tracks go, and an unknown kind reads as audio"
	);
	const [shots, other] = timeline.tracks;
	assert.deepEqual(
		shots.items.map((item) => [item.id, item.start, item.end]),
		[
			["s01", 0, 4],
			["s04", 0, 0],
			["s02", 4, 9.123],
			["s01.2", 9.2, 12],
		],
		"sorted by start, a repeated id numbered, a time before the start clamped to it, an item with no start dropped"
	);
	const [dawn, , pier] = shots.items;
	assert.equal(dawn.in, 2.5);
	assert.equal("secret" in dawn, false);
	assert.equal(pier.speed, undefined, "a speed of 1 says nothing");
	assert.equal(other.items[0].id, "track3-1");
	assert.throws(() => normalizeTimeline({ title: "No tracks" }), /tracks/);
});

test("a video-kit edit reads as shots, overlays, narration, music and the takes' own sound", async () => {
	write("trailer/jobs/n01.json", { voice_id: "v1", text: "It started with a kitchen." });
	write("trailer/jobs/dawn.json", { model: "veo/3.1", prompt: "A kitchen at dawn, slow push in" });
	write("trailer/takes/dawn.mp4", "");
	for (let frame = 0; frame < 12; frame += 1) write(`trailer/edit/seq/title/${String(frame).padStart(4, "0")}.png`, "");
	const edit = write("trailer/edit/cut.edl.json", {
		name: "Trailer",
		segments: [
			{ id: "s01", src: "takes/dawn.mp4", dur: 2, in: 0.5 },
			{ id: "s02", src: "takes/dawn.mp4", dur: 3, in: 3, over: { seq: "title", at: 0.5 } },
		],
		sound: [
			{ clip: "n01", at: "s01+0.2", dur: 1.5 },
			{ clip: "dawn", at: "s01", from: 0.5, dur: 2 },
			{ clip: "dawn", at: "s02", from: 3, dur: 3 },
			{ clip: "score", at: 0, dur: 5, music: true, gain: 0.5 },
		],
	});
	assert.equal(isVideoKitEdit(edit), true);
	assert.equal(isVideoKitEdit(join(DIR, "trailer/cut.edl.json")), false, "only inside edit/");

	const timeline = await videoKitTimeline(edit);
	assert.equal(timeline.title, "Trailer · cut");
	assert.equal(timeline.media, "cut.mp4");
	const track = (id) => timeline.tracks.find((each) => each.id === id);
	assert.deepEqual(
		track("shots").items.map((item) => [item.id, item.start, item.end, item.source, item.in]),
		[
			["s01", 0, 2, "../takes/dawn.mp4", 0.5],
			["s02", 2, 5, "../takes/dawn.mp4", 3],
		]
	);
	assert.equal(track("shots").items[0].detail, "veo/3.1. Prompt: A kitchen at dawn, slow push in");
	assert.deepEqual(
		track("overlays").items.map((item) => [item.id, item.start, item.end]),
		[["s02.over", 2.5, 3]],
		"an overlay lasts as long as its frames, at 24 a second"
	);
	assert.deepEqual(
		track("voice").items.map((item) => [item.id, item.start, item.end, item.text]),
		[["n01", 0.2, 1.7, "It started with a kitchen."]]
	);
	assert.deepEqual(
		track("take").items.map((item) => [item.id, item.label, item.start, item.end]),
		[
			["s01.sound", "dawn", 0, 2],
			["s02.sound", "dawn", 2, 5],
		],
		"a take cut in twice has a sound for each shot"
	);
	assert.deepEqual(
		track("music").items.map((item) => [item.id, item.start, item.end, item.gain]),
		[["score", 0, 5, 0.5]]
	);
	assert.equal(timelineMedia({ path: edit }, timeline), join(DIR, "trailer/edit/cut.mp4"));
});
