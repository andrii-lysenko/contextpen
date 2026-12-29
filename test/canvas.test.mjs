import assert from "node:assert/strict";
import { test } from "node:test";

import { assignRefs, colorWords, describeCanvas, diffCanvas, diffSummary, refOf, snapshotOf } from "../plugin/web/canvas-words.js";

let clock = 1;
/** An element as Excalidraw keeps one, with what the words need. */
const element = (type, id, more = {}) => ({
	id,
	type,
	x: 0,
	y: 0,
	width: 160,
	height: 70,
	version: 1,
	isDeleted: false,
	strokeColor: "#1e1e1e",
	backgroundColor: "transparent",
	strokeStyle: "solid",
	groupIds: [],
	frameId: null,
	updated: clock++,
	...more,
});
const ref = (name) => ({ customData: { contextpen: { ref: name } } });
const label = (id, container, text) => element("text", id, { containerId: container, text, originalText: text });
const arrow = (id, from, to, more = {}) =>
	element("arrow", id, {
		x: 160,
		y: 35,
		points: [
			[0, 0],
			[90, 0],
		],
		startBinding: from ? { elementId: from } : null,
		endBinding: to ? { elementId: to } : null,
		endArrowhead: "arrow",
		startArrowhead: null,
		...more,
	});

/** A small plan: two boxes joined by a labelled arrow, a note, a frame round the boxes, a loop sketched round one. */
const plan = () => ({
	elements: [
		element("frame", "f", { x: -40, y: -60, width: 500, height: 200, name: "Signup", ...ref("fr1") }),
		element("rectangle", "a", { x: 0, y: 0, frameId: "f", ...ref("r1") }),
		label("a-label", "a", "Sign up"),
		element("rectangle", "b", { x: 250, y: 0, frameId: "f", backgroundColor: "#a5d8ff", strokeColor: "#1971c2", ...ref("r2") }),
		label("b-label", "b", "Verify\nemail"),
		arrow("c", "a", "b", ref("a1")),
		label("c-label", "c", "then"),
		element("rectangle", "n", { x: 0, y: 200, width: 200, height: 120, backgroundColor: "#ffec99", strokeColor: "#f08c00", ...ref("r3") }),
		label("n-label", "n", "What if they never verify?"),
		element("text", "t", { x: 0, y: -140, width: 120, height: 30, text: "Q4 plan", originalText: "Q4 plan", fontSize: 32, ...ref("t1") }),
		element("freedraw", "s", {
			x: 230,
			y: -20,
			points: Array.from({ length: 41 }, (_, index) => {
				const angle = (index / 40) * Math.PI * 2.05;
				return [100 + Math.cos(angle) * 110, 55 + Math.sin(angle) * 60];
			}),
			...ref("f1"),
		}),
	],
});

test("every thing gets a short id by its kind, a copy gets its own, and a number is never given twice", () => {
	const elements = [
		element("rectangle", "x1", ref("r4")),
		element("rectangle", "x2"),
		element("ellipse", "x3"),
		element("rectangle", "x4", { ...ref("r4"), updated: clock + 10 }),
		label("x5", "x1", "inside"),
	];
	const { given, counters } = assignRefs(elements, { r: 7 });
	assert.equal(given.has("x1"), false, "the first with r4 keeps it");
	assert.equal(given.get("x2"), "r8", "numbers go on from the highest given, r7");
	assert.equal(given.get("x3"), "o1");
	assert.equal(given.get("x4"), "r9", "the copy, made later, gets a new id");
	assert.equal(given.has("x5"), false, "words in a shape belong to the shape");
	assert.equal(counters.r, 9);
});

test("what the person is drawing or dragging keeps the id it holds, and gets none, nor a number, until they're done", () => {
	const elements = [element("rectangle", "held", ref("r1")), element("rectangle", "drawing"), element("ellipse", "free")];
	const { given, counters } = assignRefs(elements, { r: 1 }, { skip: new Set(["held", "drawing"]) });
	assert.equal(given.has("held"), false);
	assert.equal(given.has("drawing"), false, "an id waits till the drawing's done");
	assert.equal(given.get("free"), "o1", "the rest get theirs");
	assert.equal(counters.r, 1, "no number is used up meanwhile");
	// A copy being dragged off its original: the original keeps the id, the copy gets one once it's put down.
	const original = element("rectangle", "original", ref("r1"));
	const copy = element("rectangle", "copy", { ...ref("r1"), updated: clock + 10 });
	assert.equal(assignRefs([original, copy], { r: 1 }, { skip: new Set(["copy"]) }).given.size, 0);
	assert.equal(assignRefs([original, copy], { r: 1 }).given.get("copy"), "r2");
});

test("a canvas reads as its frames, shapes, notes, text, connections and sketches, by id", () => {
	const words = describeCanvas(plan(), {
		title: "Onboarding",
		view: { x: -100, y: -200, width: 1200, height: 800, zoom: 1, selected: ["b"] },
	});
	assert.match(words, /^Canvas "Onboarding": \d+ things, spanning x/);
	assert.match(words, /Selected: r2 "Verify email"\./, "a label's words as written, not as wrapped");
	assert.match(words, /\[fr1\] frame "Signup" at \(-40, -60\) 500×200, holds r1, r2$/m);
	assert.match(words, /\[r2\] box "Verify email" in fr1 at \(250, 0\) 160×70, light blue fill, blue line/);
	assert.match(words, /\[r3\] note "What if they never verify\?" at \(0, 200\)/);
	assert.match(words, /\[t1\] text "Q4 plan" at \(0, -140\) 120×30, 32px/);
	assert.match(words, /\[a1\] arrow r1 → r2 "then"/);
	assert.match(words, /\[f1\] loop round r2/);
	assert.doesNotMatch(words, /a-label|b-label/, "labels aren't things of their own");
});

test("an empty canvas says so, and Claude's own ink is listed as Claude's", () => {
	assert.match(describeCanvas({ elements: [] }, { title: "Blank" }), /Canvas "Blank" is empty\./);
	const inked = plan();
	inked.elements.push(
		element("freedraw", "ink", {
			points: [
				[0, 0],
				[10, 10],
			],
			customData: { contextpen: { ref: "f9", by: "claude", ink: true, reading: 'circled r2 "Verify email"', label: "drop-off" } },
		})
	);
	assert.match(describeCanvas(inked), /Your ink \(Claude's marks on the canvas\):\n- \[f9\] circled r2 "Verify email" "drop-off"/);
});

test("what the person changed reads as added, changed and removed, by id", () => {
	const before = snapshotOf(plan());
	const after = plan();
	after.elements = after.elements.filter((one) => one.id !== "t");
	const box = after.elements.find((one) => one.id === "a");
	box.x -= 200;
	after.elements.find((one) => one.id === "b-label").originalText = "Confirm email";
	after.elements.push(element("ellipse", "e", { x: 600, y: 0, ...ref("o1") }), label("e-label", "e", "Invite the team"));
	const diff = diffCanvas(before, snapshotOf(after));
	assert.deepEqual(diff.added, ['o1 ellipse "Invite the team"']);
	assert.deepEqual(diff.removed, ['t1 text "Q4 plan"']);
	assert.ok(diff.changed.includes('r1 box "Sign up": moved left 200'));
	assert.ok(diff.changed.includes('r2 box "Confirm email": "Verify email" → "Confirm email"'));
	assert.equal(diff.empty, false);
	assert.match(diffSummary(diff), /^added o1 ellipse "Invite the team"; changed r1 box "Sign up", r2 box "Confirm email"; removed t1/);
	assert.equal(diffCanvas(before, snapshotOf(plan())).empty, true, "nothing changed, nothing to say");
});

test("an Alt-drag copy reads as the new thing: the box left in place keeps its id, and the arrow on it is as it was", () => {
	const scene = (elements) => ({ elements: [...elements, element("rectangle", "db", { x: 0, y: 300, ...ref("r5") }), label("db-label", "db", "Postgres")] });
	const before = snapshotOf(
		scene([
			element("rectangle", "billing", { x: 0, y: 0, ...ref("r3") }),
			label("billing-label", "billing", "Billing"),
			arrow("reads", "billing", "db", { x: 80, y: 70, points: [[0, 0], [0, 230]], ...ref("a1") }),
		])
	);
	// Excalidraw's Alt-drag leaves a copy where the box was, with its ref, its arrow and an older `updated`, and
	// moves the box itself on: the copy keeps r3, and the box that moved is given r4.
	const after = snapshotOf(
		scene([
			element("rectangle", "copy", { x: 0, y: 0, ...ref("r3"), updated: 1 }),
			label("copy-label", "copy", "Billing"),
			element("rectangle", "billing", { x: 400, y: 0, ...ref("r4"), updated: clock + 10 }),
			label("billing-label", "billing", "Billing"),
			arrow("reads", "copy", "db", { x: 80, y: 70, points: [[0, 0], [0, 230]], ...ref("a1") }),
		])
	);
	const diff = diffCanvas(before, after);
	assert.deepEqual(diff.added, ['r4 box "Billing"']);
	assert.deepEqual(diff.changed, [], "r3 stays where it was, and its arrow still joins it");
	assert.deepEqual(diff.removed, []);
	assert.equal(diffSummary(diff), 'added r4 box "Billing"');
	// A file saved before the copy got its own id: one of the two keeps r3, the other reads as new.
	const unsaved = diffCanvas(before, { ...after, billing: { ...after.billing, ref: "r3" } });
	assert.equal(unsaved.added.length, 1);
	assert.match(unsaved.added[0], /^billing box "Billing"$/);
	assert.deepEqual(unsaved.changed, []);
});

test("a thing just given its id is the thing it was: a file made elsewhere reads as unchanged once the page gives its ids", () => {
	// Drawn in another Excalidraw, the file has no ids; Claude saw it so, then the canvas page gave each thing one.
	const plain = [element("rectangle", "aaaaaaaaaa"), label("a-label", "aaaaaaaaaa", "API"), element("ellipse", "bbbbbbbbbb", { x: 300 })];
	const before = snapshotOf({ elements: plain });
	const given = plain.map((one) => (one.id === "aaaaaaaaaa" ? { ...one, version: 2, ...ref("r1") } : one.id === "bbbbbbbbbb" ? { ...one, version: 2, ...ref("o1") } : one));
	assert.equal(diffCanvas(before, snapshotOf({ elements: given })).empty, true, "nothing the person did");
	const moved = given.map((one) => (one.id === "aaaaaaaaaa" ? { ...one, x: 200 } : one));
	const diff = diffCanvas(before, snapshotOf({ elements: moved }));
	assert.deepEqual(diff.changed, ['r1 box "API": moved right 200'], "a move reads as the move, by the new id");
	assert.deepEqual([diff.added, diff.removed], [[], []]);
});

test("an arrow still bound to a thing that's gone reads as it was, until it's joined to another", () => {
	const scene = (to) => ({ elements: [element("rectangle", "kept", ref("r1")), arrow("loose", "kept", to, ref("a1"))] });
	assert.equal(diffCanvas(snapshotOf(scene("deleted-box")), snapshotOf(scene("deleted-box"))).empty, true);
	assert.deepEqual(diffCanvas(snapshotOf(scene("deleted-box")), snapshotOf(scene("kept"))).changed, ["a1 arrow r1 → r1: now r1 → r1"]);
});

test("a box Claude adds by the name of one the person removed leaves the removal theirs", () => {
	// What Claude has seen: the person's box, and Claude's new one by the same name once the person removed theirs.
	const before = snapshotOf({
		elements: [element("rectangle", "theirs", ref("api")), label("theirs-label", "theirs", "API"), element("rectangle", "claudes", { x: 400, ...ref("api") }), label("claudes-label", "claudes", "API v2")],
	});
	const after = snapshotOf({ elements: [element("rectangle", "claudes", { x: 400, ...ref("api") }), label("claudes-label", "claudes", "API v2")] });
	const diff = diffCanvas(before, after);
	assert.deepEqual(diff.removed, ['api box "API"']);
	assert.deepEqual([diff.added, diff.changed], [[], []], "Claude's box is as Claude left it");
});

test("a change to a thing whose words hold a colon reads whole, in the summary too", () => {
	const before = snapshotOf({ elements: [element("rectangle", "a", ref("r1")), label("a-label", "a", "Note: call Bob")] });
	const after = snapshotOf({ elements: [element("rectangle", "a", { ...ref("r1"), x: 200 }), label("a-label", "a", "Note: call Bob")] });
	const diff = diffCanvas(before, after);
	assert.deepEqual(diff.changes, [{ who: 'r1 box "Note: call Bob"', what: "moved right 200" }]);
	assert.deepEqual(diff.changed, ['r1 box "Note: call Bob": moved right 200']);
	assert.equal(diffSummary(diff), 'changed r1 box "Note: call Bob"');
});

test("a canvas too big to list says how many more of each kind there are, each count its own", () => {
	const shapes = Array.from({ length: 5 }, (_, index) => element("rectangle", `s${index}`, { x: index * 200, ...ref(`r${index + 1}`) }));
	const texts = Array.from({ length: 3 }, (_, index) => element("text", `t${index}`, { x: index * 200, y: 400, text: `T${index}`, originalText: `T${index}`, ...ref(`t${index + 1}`) }));
	const words = describeCanvas({ elements: [...shapes, ...texts] }, { max: 2 });
	assert.match(words, /Shapes and notes:\n- \[r1\][^\n]*\n- \[r2\][^\n]*\n- and 3 more\nText:\n- and 3 more$/);
});

test("colours read as words", () => {
	assert.equal(colorWords("#e03131"), "red");
	assert.equal(colorWords("#a5d8ff"), "light blue");
	assert.equal(colorWords("#ffec99"), "light yellow");
	assert.equal(colorWords("#1e1e1e"), "black");
	assert.equal(colorWords("transparent"), null);
});

test("an element saved while the plugin was called Inkwell keeps its id", () => {
	assert.equal(refOf({ customData: { inkwell: { ref: "r3" } } }), "r3");
	assert.equal(refOf({ customData: { contextpen: { ref: "r4" }, inkwell: { ref: "r3" } } }), "r4", "the plugin's own name wins");
	assert.equal(refOf({ customData: {} }), null);
});

