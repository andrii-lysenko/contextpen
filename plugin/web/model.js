/**
 * The 3D view: a model (glTF, OBJ or STL) to turn round, with its parts named, marked up with the same kit as a
 * page. Click a part to comment on it; draw on the model and the stroke reads as the parts it goes round ("circled
 * the mesh Seat (material Oak), seen from the front-left"). Each mark keeps the view it was made from: its ink shows
 * from there, its pin stays on the part as the model turns, and going to the mark turns the camera back to it.
 * Claude points at parts by their ids (thing:seat), from the outline.
 */
import { classifyStroke, isFlat, markVerb, regionWords, strokeBox } from "./engine.js";
import { kit } from "./kit.js";
import { ORBIT_CSS, orbitSvg } from "./orbit.js";
import * as THREE from "/vendor/three/three.js";

const board = new URLSearchParams(location.search).get("board");
const media = await fetch(`/api/media/${board}`).then((response) => response.json());
const fileName = String(media.name ?? media.title).split("/").pop();
const extension = fileName.split(".").pop().toLowerCase();

const $ = (selector) => document.querySelector(selector);
const stage = $(".stage");
const view = $(".view");
const pinsLayer = $(".pins3d");
const stateLine = $(".state");
const cards = $(".cards");
const partList = $(".parts ul");

document.title = `${media.title} · ContextPen`;
document.head.append(Object.assign(document.createElement("style"), { textContent: ORBIT_CSS }));
$(".brand .mark").innerHTML = orbitSvg({ size: 18, state: "intro" });
$(".file").textContent = media.title;

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;
const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// --- The scene ----------------------------------------------------------------------------------------------------

let renderer;
try {
	renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
} catch {
	stateLine.className = "state error";
	stateLine.textContent = "This browser can't draw 3D here (WebGL is off or not there). Open the page in Chrome, Safari or Firefox with hardware acceleration on.";
	for (const element of [$(".tools"), $(".help")]) element.hidden = true;
	throw new Error("No WebGL");
}
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NeutralToneMapping;
view.append(renderer.domElement);
const canvas = renderer.domElement;

const scene = new THREE.Scene();
scene.background = new THREE.Color("#19191b");
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new THREE.RoomEnvironment(), 0.04).texture;
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
const controls = new THREE.OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
let grid = null;
let root = null;
/** Why the model didn't open, for the outline, when it didn't. */
let loadError = "";
/** The model's middle and size, for framing it and for saying where a view is from. */
let bounds = { center: new THREE.Vector3(), size: new THREE.Vector3(1, 1, 1), radius: 1 };

// Drawn when something changes, and while the controls are still easing to a stop.
let pending = false;
const requestRender = () => {
	if (pending) return;
	pending = true;
	requestAnimationFrame(frameStep);
};
const frameStep = () => {
	pending = false;
	const moving = controls.update();
	renderer.render(scene, camera);
	placePins({ settled: !moving && !flight });
	if (moving || flight) requestRender();
};
controls.addEventListener("change", requestRender);

const resize = () => {
	const { width, height } = view.getBoundingClientRect();
	if (!width || !height) return;
	renderer.setSize(width, height, false);
	camera.aspect = width / height;
	camera.updateProjectionMatrix();
	requestRender();
	kit.relayout();
};
new ResizeObserver(resize).observe(view);

// --- The model and its parts ---------------------------------------------------------------------------------------

/** Every mesh, with a name a person and Claude can both use, and an id unique in the model. */
let parts = [];
let partsById = new Map();

const materialNames = (mesh) =>
	[...new Set((Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((material) => material?.name).filter(Boolean))];
const trianglesOf = (mesh) => {
	const geometry = mesh.geometry;
	if (!geometry) return 0;
	return Math.round((geometry.index ? geometry.index.count : (geometry.attributes.position?.count ?? 0)) / 3);
};
const slug = (text) =>
	String(text)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "") || "part";

const indexParts = () => {
	const found = [];
	const taken = new Map();
	root.traverse((object) => {
		if (!object.isMesh) return;
		const materials = materialNames(object);
		const name = object.name || object.parent?.name || materials[0] || `mesh ${found.length + 1}`;
		const base = slug(name);
		const count = (taken.get(base) ?? 0) + 1;
		taken.set(base, count);
		const id = count === 1 ? base : `${base}-${count}`;
		found.push({ id, name, mesh: object, materials, triangles: trianglesOf(object) });
	});
	parts = found;
	partsById = new Map(found.map((part) => [part.id, part]));
	for (const part of found) part.mesh.userData.partId = part.id;
};

const partOf = (object) => {
	for (let at = object; at; at = at.parent) if (at.userData?.partId) return partsById.get(at.userData.partId);
	return null;
};

/**
 * The part Claude means by thing:<…>: the one with that id, else the one with that name as the marks show it
 * ("Seat", in any case), else the one whose id the name makes ("front wheel" is front-wheel). Names come first, as
 * names unlike each other can make one id, and a name with no letter or digit in a-z makes only the stand-in such
 * names share (part).
 */
const partNamed = (said) => {
	const text = String(said).trim();
	const lower = text.toLowerCase();
	return (
		partsById.get(text) ??
		parts.find((part) => part.name === text) ??
		parts.find((part) => part.name.toLowerCase() === lower) ??
		(/[a-z0-9]/.test(lower) ? partsById.get(slug(text)) : undefined)
	);
};

/** A part as a mark names it, and as Claude reads it (with its id to point back at). */
const partWords = (part) => ({
	human: `the mesh ${part.name}`,
	context: `the mesh ${part.name}${part.materials.length ? ` (material ${part.materials.join(", ")})` : ""} [thing:${part.id}]`,
});

const boxOf = (object) => new THREE.Box3().setFromObject(object);

const loadModel = async () => {
	const url = `/media/${board}/${encodeURIComponent(fileName)}`;
	if (extension === "glb" || extension === "gltf") {
		const gltf = await new THREE.GLTFLoader().loadAsync(url);
		return gltf.scene;
	}
	if (extension === "obj") {
		const group = await new THREE.OBJLoader().loadAsync(url);
		group.traverse((object) => {
			if (object.isMesh && (!object.material || object.material.type === "MeshPhongMaterial")) {
				object.material = new THREE.MeshStandardMaterial({ color: "#c9c4b8", roughness: 0.7, name: object.material?.name ?? "" });
			}
		});
		return group;
	}
	if (extension === "stl") {
		const geometry = await new THREE.STLLoader().loadAsync(url);
		geometry.computeVertexNormals();
		const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: "#c9c4b8", roughness: 0.6, metalness: 0.05 }));
		mesh.name = fileName.replace(/\.stl$/i, "");
		return mesh;
	}
	throw new Error(`ContextPen's 3D view reads .glb, .gltf, .obj and .stl, not .${extension}.`);
};

/** The file a load failed for when the hub didn't have it, by the loader's own words, or null. */
const lostFile = (why) => {
	const named = /fetch for "([^"]+)" responded with 404/.exec(why)?.[1] ?? /Failed to load buffer "([^"]+)"/.exec(why)?.[1];
	if (!named || named.startsWith("data:")) return null;
	try {
		return decodeURIComponent(new URL(named, location.href).pathname.split("/").pop());
	} catch {
		return null;
	}
};

/** Why a model didn't open, as the person can act on it, from what the loader said. */
const failureWords = (why) => {
	// A file the hub didn't have: the model itself (moved or deleted), or one it needs beside it (its .bin).
	const lost = lostFile(why);
	if (lost === fileName) return `${media.title} ${media.file ? `isn't at ${media.file}` : "isn't there"} any more: it was moved or deleted. Open it again from where it is now.`;
	if (lost) return `${media.title} needs ${lost} beside it, and it isn't there: export the model again with its files, or as one .glb.`;
	if (/draco|meshopt|KHR_texture_basisu/i.test(why)) return "This model is compressed in a way the 3D view can't read yet (Draco, meshopt or Basis). Export it without compression.";
	if (/JSON|Unexpected token|magic|Unsupported asset|version/i.test(why)) {
		return `${media.title} isn't a ${extension === "glb" || extension === "gltf" ? "glTF" : extension.toUpperCase()} model the 3D view can read. Export it again as .glb, .gltf, .obj or .stl. (${short(why, 120)})`;
	}
	return `Couldn't open the model: ${short(why, 200)}`;
};

/**
 * Opens the model, or opens it again after it changed, keeping where the camera was. `wasTyping` says the person
 * was writing in the comment box when they asked for it, so the keyboard goes back there.
 */
const openModel = async ({ keepView = false, wasTyping = false } = {}) => {
	let next;
	try {
		next = await loadModel();
	} catch (error) {
		stateLine.hidden = false;
		stateLine.className = "state error";
		stateLine.textContent = failureWords(String(error?.message ?? error));
		// Nothing to turn or fit: the controls step aside, and the outline says why.
		for (const element of [$(".tools"), $(".help")]) element.hidden = true;
		loadError = stateLine.textContent;
		return;
	}
	// Whether a model was on screen to keep the view of: not after a first load that failed.
	const hadModel = Boolean(root);
	// What the person was picking and saying, carried onto the new parts: the parts keep their ids by their names.
	// Words still in the box after their part went in an export before carry on as they are.
	const carry =
		keepView && (chosen || !composer.hidden)
			? { ids: chosen?.ids ?? [], at: chosen?.at ?? null, text: composerInput.value, focused: wasTyping || document.activeElement === composerInput }
			: null;
	clearChoice();
	// A part lit under the pointer in the list goes back to its own look too: its list item goes without the pointer
	// leaving it, and the new part of that id would otherwise take the old part's material.
	for (const id of [...lit.keys()]) light(partsById.get(id), false);
	surfaceCache.clear();
	if (root) {
		scene.remove(root);
		root.traverse((object) => {
			object.geometry?.dispose?.();
			for (const material of [object.material].flat()) {
				if (!material) continue;
				for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
				material.dispose?.();
			}
		});
	}
	root = next;
	scene.add(root);
	indexParts();
	const box = boxOf(root);
	bounds = { center: box.getCenter(new THREE.Vector3()), size: box.getSize(new THREE.Vector3()), radius: Math.max(1e-3, box.getBoundingSphere(new THREE.Sphere()).radius) };
	if (grid) scene.remove(grid);
	const span = Math.max(bounds.size.x, bounds.size.z) * 2.2 || 1;
	grid = new THREE.GridHelper(span, 20, 0x4a4843, 0x2e2d2a);
	grid.position.set(bounds.center.x, box.min.y, bounds.center.z);
	grid.visible = $(".grid").classList.contains("on");
	scene.add(grid);
	camera.near = bounds.radius / 500;
	camera.far = bounds.radius * 200;
	camera.updateProjectionMatrix();
	if (!keepView || !hadModel) frameAll({ instant: true });
	stateLine.hidden = parts.length > 0;
	if (!parts.length) {
		stateLine.className = "state";
		stateLine.textContent = `${media.title} has no meshes to show: export it with its geometry.`;
	}
	loadError = "";
	for (const element of [$(".tools"), $(".help")]) element.hidden = false;
	const triangles = parts.reduce((sum, part) => sum + part.triangles, 0);
	const materials = new Set(parts.flatMap((part) => part.materials));
	$(".meta").textContent = [`${parts.length} part${parts.length === 1 ? "" : "s"}`, `${triangles.toLocaleString("en")} triangles`, materials.size ? `${materials.size} material${materials.size === 1 ? "" : "s"}` : null, sizeWords()]
		.filter(Boolean)
		.join(" · ");
	drawParts();
	if (carry) keepChoice(carry);
	marksDrawn = "";
	drawMarks();
	requestRender();
	kit.relayout();
};

/**
 * The choice as it was before the model loaded again: the parts that still exist picked and lit again, the words
 * typed and the keyboard where they were (in the box, or wherever else the person had it, such as the parts'
 * search). When none is left, the words stay, and the box says to pick again.
 */
const keepChoice = ({ ids, at, text, focused }) => {
	const kept = ids.filter((id) => partsById.has(id));
	if (kept.length) {
		choose(kept, { at, focus: focused });
		composerInput.value = text;
		return;
	}
	if (!text.trim()) return;
	composer.hidden = false;
	composerInput.value = text;
	composer.querySelector(".what-words").replaceChildren(
		Object.assign(document.createElement("b"), { textContent: "The part changed" }),
		" in the new export: click it again, and your words go with it"
	);
	composerInput.placeholder = "What should change in this part?";
	placeComposerAt(at ?? centreOf(stage.getBoundingClientRect()));
	if (focused) composerInput.focus({ preventScroll: true });
};

const centreOf = (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });

const sizeWords = () => `${round(bounds.size.x, 2)} × ${round(bounds.size.y, 2)} × ${round(bounds.size.z, 2)}`;

// --- Views: where the camera is, in words, and going back to one --------------------------------------------------

const viewNow = () => ({ position: camera.position.toArray().map((value) => round(value, 4)), target: controls.target.toArray().map((value) => round(value, 4)) });

/** Where a view looks from, as a person says it: "from the front-left, slightly above". glTF's front faces +Z. */
const viewWords = (seen = viewNow()) => {
	const from = new THREE.Vector3(...seen.position).sub(new THREE.Vector3(...seen.target)).normalize();
	const degrees = (Math.atan2(from.x, from.z) * 180) / Math.PI;
	const sides = ["front", "front-right", "right", "back-right", "back", "back-left", "left", "front-left"];
	const side = sides[((Math.round(degrees / 45) % 8) + 8) % 8];
	const up = from.y;
	const height = up > 0.85 ? ", from above" : up > 0.45 ? ", above" : up > 0.15 ? ", slightly above" : up < -0.45 ? ", from below" : up < -0.15 ? ", slightly below" : "";
	return up > 0.97 ? "from straight above" : up < -0.97 ? "from straight below" : `from the ${side}${height}`;
};

/** Whether the camera is at (or very near) a view: a mark's ink belongs to the view it was drawn from. */
const isAtView = (seen) => {
	if (!seen) return true;
	const target = new THREE.Vector3(...seen.target);
	const position = new THREE.Vector3(...seen.position);
	const reach = bounds.radius;
	return camera.position.distanceTo(position) < reach * 0.06 && controls.target.distanceTo(target) < reach * 0.06;
};

/** The camera going to a view, eased, the way a person would turn the model to it. */
let flight = null;
let landed = null;
const flyTo = (seen, { instant = false } = {}) =>
	new Promise((done) => {
		// A flight already under way ends here: whoever waited on it goes on.
		landed?.();
		landed = done;
		const to = { position: new THREE.Vector3(...seen.position), target: new THREE.Vector3(...seen.target) };
		if (instant) {
			camera.position.copy(to.position);
			controls.target.copy(to.target);
			controls.update();
			requestRender();
			return done();
		}
		const from = { position: camera.position.clone(), target: controls.target.clone() };
		const started = performance.now();
		const length = 520;
		flight = () => {
			const t = Math.min(1, (performance.now() - started) / length);
			const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
			camera.position.lerpVectors(from.position, to.position, eased);
			controls.target.lerpVectors(from.target, to.target, eased);
			if (t >= 1) {
				flight = null;
				landed = null;
				kit.setVisibility(isVisible);
				kit.relayout();
				done();
			}
		};
		const step = () => {
			flight?.();
			controls.update();
			renderer.render(scene, camera);
			placePins({ settled: !flight });
			if (flight) requestAnimationFrame(step);
		};
		requestAnimationFrame(step);
	});

/** A view that shows some parts whole, from the side the camera is on now. */
const viewOf = (objects, { whole = false } = {}) => {
	const box = new THREE.Box3();
	for (const object of objects) box.expandByObject(object);
	const center = box.getCenter(new THREE.Vector3());
	// A part whole, with some of the model round it, so it's clear where it is.
	const sphere = box.getBoundingSphere(new THREE.Sphere()).radius;
	const radius = whole ? sphere : Math.max(sphere * 1.5, bounds.radius * 0.45);
	const direction = camera.position.clone().sub(controls.target).normalize();
	if (!Number.isFinite(direction.x) || direction.lengthSq() === 0) direction.set(0.6, 0.45, 1).normalize();
	const distance = (radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.1;
	return { position: center.clone().addScaledVector(direction, distance).toArray(), target: center.toArray() };
};

const frameAll = ({ instant = false } = {}) => {
	// Nothing opened, nothing to fit.
	if (!root) return Promise.resolve();
	const start = camera.position.lengthSq() ? null : new THREE.Vector3(0.6, 0.45, 1).normalize();
	if (start) camera.position.copy(bounds.center).addScaledVector(start, bounds.radius * 3);
	return flyTo(viewOf([root], { whole: true }), { instant });
};

// --- Picking: what's under a point -------------------------------------------------------------------------------

const raycaster = new THREE.Raycaster();
/** The part under a point on the screen, and where on it (in the world, and on the mesh itself). */
const pick = (clientX, clientY) => {
	if (!root) return null;
	const rect = canvas.getBoundingClientRect();
	const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
	raycaster.setFromCamera(ndc, camera);
	const hit = raycaster.intersectObject(root, true).find((one) => one.object.isMesh && one.object.visible);
	if (!hit) return null;
	const part = partOf(hit.object);
	if (!part) return null;
	return { part, world: hit.point.clone(), local: part.mesh.worldToLocal(hit.point.clone()) };
};

/** Where a part's box is on the screen, in the page's viewport. */
const screenBox = (object) => {
	const box = boxOf(object);
	const rect = canvas.getBoundingClientRect();
	const corners = [];
	for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z).project(camera));
	const xs = corners.map((corner) => rect.left + ((corner.x + 1) / 2) * rect.width);
	const ys = corners.map((corner) => rect.top + ((1 - corner.y) / 2) * rect.height);
	const left = clamp(Math.min(...xs), rect.left, rect.right);
	const top = clamp(Math.min(...ys), rect.top, rect.bottom);
	return { x: left, y: top, width: Math.max(6, clamp(Math.max(...xs), rect.left, rect.right) - left), height: Math.max(6, clamp(Math.max(...ys), rect.top, rect.bottom) - top) };
};

// --- Hovering and choosing parts -----------------------------------------------------------------------------------

const hovertip = Object.assign(document.createElement("div"), { className: "hovertip", hidden: true });
document.body.append(hovertip);
let hovered = null;
/** Parts picked to comment on, each shown a little lit; and where on the first the pointer was. */
let chosen = null;
const lit = new Map();

const light = (part, on) => {
	if (on && !lit.has(part.id)) {
		const original = part.mesh.material;
		const tint = (material) => {
			const copy = material.clone();
			if (copy.emissive) {
				copy.emissive = new THREE.Color("#3c5cff");
				copy.emissiveIntensity = 0.55;
			}
			return copy;
		};
		lit.set(part.id, original);
		part.mesh.material = Array.isArray(original) ? original.map(tint) : tint(original);
	} else if (!on && lit.has(part.id)) {
		part.mesh.material = lit.get(part.id);
		lit.delete(part.id);
	}
	requestRender();
};

const isDrawingTool = () => kit.state.holding || kit.state.tool !== "pointer";
let pressed = null;
canvas.addEventListener("pointerdown", (event) => {
	pressed = { x: event.clientX, y: event.clientY, at: performance.now() };
	hovertip.hidden = true;
});
let hoverQueued = null;
canvas.addEventListener("pointermove", (event) => {
	if (pressed || isDrawingTool()) return;
	// Picking a large model takes a while: once a frame, at the pointer's latest place.
	const queued = !hoverQueued;
	hoverQueued = { x: event.clientX, y: event.clientY };
	if (queued) requestAnimationFrame(hoverAt);
});
const hoverAt = () => {
	const event = { clientX: hoverQueued.x, clientY: hoverQueued.y };
	hoverQueued = null;
	if (pressed || isDrawingTool()) return;
	const found = pick(event.clientX, event.clientY);
	hovered = found?.part ?? null;
	canvas.classList.toggle("over", Boolean(hovered));
	for (const item of partList.children) item.classList.toggle("over", item.dataset.id === hovered?.id);
	hovertip.hidden = !hovered;
	if (hovered) {
		hovertip.textContent = `${hovered.name}${hovered.materials.length ? ` · ${hovered.materials[0]}` : ""}`;
		Object.assign(hovertip.style, { left: `${event.clientX + 14}px`, top: `${event.clientY + 12}px` });
	}
};
canvas.addEventListener("pointerleave", () => {
	hovertip.hidden = true;
	canvas.classList.remove("over");
});
canvas.addEventListener("pointerup", (event) => {
	const press = pressed;
	pressed = null;
	if (!press || isDrawingTool()) return;
	// A click, not a turn: the part under it is picked to comment on (Shift adds it to those picked).
	if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4 || performance.now() - press.at > 600) return;
	const found = pick(event.clientX, event.clientY);
	if (!found) {
		if (!composerInput.value.trim()) clearChoice();
		return;
	}
	choose([found.part.id], { adding: event.shiftKey || event.metaKey, hit: found, at: { x: event.clientX, y: event.clientY } });
});

/** Picks parts to comment on, and opens the comment box on them: with the keyboard in it, unless `focus` is false. */
const choose = (ids, { adding = false, hit = null, at = null, focus = true } = {}) => {
	let next = ids;
	if (adding && chosen) next = chosen.ids.includes(ids[0]) ? chosen.ids.filter((id) => id !== ids[0]) : [...chosen.ids, ...ids];
	for (const id of chosen?.ids ?? []) if (!next.includes(id)) light(partsById.get(id), false);
	if (!next.length) return clearChoice();
	for (const id of next) light(partsById.get(id), true);
	chosen = { ids: next, hit: hit ?? chosen?.hit ?? null, at: at ?? chosen?.at ?? null };
	for (const item of partList.children) item.classList.toggle("chosen", next.includes(item.dataset.id));
	openComposer({ focus });
};

const clearChoice = () => {
	for (const id of chosen?.ids ?? []) light(partsById.get(id), false);
	chosen = null;
	for (const item of partList.children) item.classList.remove("chosen");
	composerInput.value = "";
	composer.hidden = true;
};

// --- The comment box -----------------------------------------------------------------------------------------------

const composer = $(".composer");
const composerInput = composer.querySelector("input");

const placeComposer = () => {
	if (composer.hidden || !chosen) return;
	const named = chosen.ids.map((id) => partsById.get(id)).filter(Boolean);
	const words = composer.querySelector(".what-words");
	words.replaceChildren(
		named.length === 1 ? "Mesh · " : "",
		Object.assign(document.createElement("b"), { textContent: named.length === 1 ? named[0].name : `${named.length} parts` }),
		named.length === 1 && named[0].materials.length ? ` · ${named[0].materials.join(", ")}` : ""
	);
	composerInput.placeholder = named.length > 1 ? "What should change in these parts?" : "What should change in this part?";
	const anchor = chosen.at ?? (() => {
		const box = screenBox(named[0].mesh);
		return { x: box.x + box.width / 2, y: box.y };
	})();
	placeComposerAt(anchor);
};

/** The comment box just above a point on the stage, kept inside it. */
const placeComposerAt = (anchor) => {
	const width = composer.offsetWidth;
	const height = composer.offsetHeight;
	const stageBox = stage.getBoundingClientRect();
	Object.assign(composer.style, {
		left: `${clamp(anchor.x - width / 2, stageBox.left + 12, stageBox.right - width - 12)}px`,
		top: `${clamp(anchor.y - height - 18, stageBox.top + 12, stageBox.bottom - height - 12)}px`,
	});
};

const openComposer = ({ focus = true } = {}) => {
	composer.hidden = false;
	placeComposer();
	if (focus) composerInput.focus({ preventScroll: true });
};

/** The picked parts made a mark, with the comment as its note and the view it was made from. */
const commit = async ({ sendNow = false } = {}) => {
	if (!chosen) {
		// The words outlived their part (the model loaded again without it): they wait for a part to be picked.
		if (!composer.hidden) kit.toast("Click the part this is about first: your words stay in the box");
		return;
	}
	const named = chosen.ids.map((id) => partsById.get(id)).filter(Boolean);
	if (!named.length) return clearChoice();
	const note = composerInput.value.trim();
	const seen = viewNow();
	const hit = chosen.hit && named.includes(chosen.hit.part) ? chosen.hit : null;
	const first = named[0];
	const point = hit?.local ?? first.mesh.worldToLocal(boxOf(first.mesh).getCenter(new THREE.Vector3()));
	const where = viewWords(seen);
	const partial = {
		kind: "item",
		reading: `commented on ${named.map((part) => partWords(part).human).join(", ")}, ${where}`,
		context: `commented on ${named.map((part) => partWords(part).context).join("; ")}, ${where}`,
		targets: named.map((part, index) => ({ thing: part.id, view: seen, ...(index === 0 ? { point: point.toArray().map((value) => round(value, 5)) } : {}), comment: true })),
		ink: { kind: "box", target: { thing: first.id, view: seen, comment: true } },
	};
	if (note) partial.note = note;
	clearChoice();
	const mark = await kit.addMark(partial, { edit: false });
	snapshot(mark);
	if (sendNow) kit.send([mark.id]);
	drawMarks();
};

composer.querySelector("form").addEventListener("submit", (event) => {
	event.preventDefault();
	commit();
});
composer.querySelector(".close").addEventListener("click", clearChoice);
composer.querySelector(".frame-it").addEventListener("click", () => {
	if (!chosen) return;
	chosen.at = null;
	flyTo(viewOf(chosen.ids.map((id) => partsById.get(id).mesh))).then(placeComposer);
});
composerInput.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		clearChoice();
	} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		event.stopPropagation();
		commit({ sendNow: true });
	}
});

/** Something clicked that the keyboard reaches too: Tab to it, Enter or Space to press it. */
const pressable = (element, label, run) => {
	element.tabIndex = 0;
	element.setAttribute("role", "button");
	if (label) element.setAttribute("aria-label", label);
	element.addEventListener("keydown", (event) => {
		if (event.target !== element || (event.key !== "Enter" && event.key !== " ")) return;
		event.preventDefault();
		event.stopPropagation();
		run(event);
	});
};

// --- The parts list ------------------------------------------------------------------------------------------------

const PARTS_LISTED = 400;
const drawParts = () => {
	$(".parts .count").textContent = String(parts.length);
	const wanted = $(".parts input").value.trim().toLowerCase();
	const items = parts
		.filter((part) => !wanted || `${part.name} ${part.materials.join(" ")}`.toLowerCase().includes(wanted))
		.slice(0, PARTS_LISTED)
		.map((part) => {
			const item = document.createElement("li");
			item.dataset.id = part.id;
			item.append(Object.assign(document.createElement("span"), { textContent: part.name, title: `${part.name} [thing:${part.id}]` }));
			if (part.materials.length) item.append(Object.assign(document.createElement("small"), { textContent: part.materials.join(", ") }));
			item.classList.toggle("chosen", Boolean(chosen?.ids.includes(part.id)));
			item.addEventListener("mouseenter", () => light(part, true));
			item.addEventListener("mouseleave", () => {
				if (!chosen?.ids.includes(part.id)) light(part, false);
			});
			pressable(item, `${part.name}${part.materials.length ? `, ${part.materials.join(", ")}` : ""}`, (event) =>
				item.dispatchEvent(new MouseEvent("click", { shiftKey: event.shiftKey, metaKey: event.metaKey }))
			);
			item.addEventListener("click", (event) => {
				choose([part.id], { adding: event.shiftKey || event.metaKey });
				if (!(event.shiftKey || event.metaKey)) flyTo(viewOf([part.mesh])).then(placeComposer);
			});
			return item;
		});
	const shown = parts.filter((part) => !wanted || `${part.name} ${part.materials.join(" ")}`.toLowerCase().includes(wanted)).length;
	if (shown > PARTS_LISTED) items.push(Object.assign(document.createElement("li"), { className: "more", textContent: `and ${shown - PARTS_LISTED} more: find one by name` }));
	partList.replaceChildren(...items);
	tagParts();
};
$(".parts input").addEventListener("input", drawParts);

// --- Marks: pins on the model, ink at their view, cards beside it -------------------------------------------------

const isResolved = (mark) => mark.status === "resolved";
/** What a mark is on: the person's marks list it in their targets; Claude's keep it on their ink's target. */
const placesOf = (mark) => [...(mark.targets ?? []), ...(mark.ink?.target ? [mark.ink.target] : [])];
const viewOfMark = (mark) => placesOf(mark).find((one) => one.view)?.view;
const thingOf = (mark) => placesOf(mark).find((one) => one.thing);
const allMarks = () => [...kit.state.marks.values()].map(({ mark }) => mark);
let filter = "all";
let marksDrawn = "";

/**
 * Where a pin with no point of its own sits on its part (Claude's marks point at a part, not a spot): mark id to a
 * point in the world, found once the camera stops, as finding it tests the whole model.
 */
const surfaceCache = new Map();

/**
 * Where a mark touches the model, in the world now: on its part as the part is now, else where it was. A part with
 * no point is tested where it shows only once the camera settles; while it moves, the last place found (or the
 * part's middle) stands in, and a point in the world stays put on the screen as the camera turns.
 */
const pointOf = (mark, { settled = true } = {}) => {
	const target = thingOf(mark) ?? mark.targets?.[0];
	const part = target?.thing ? partsById.get(target.thing) : null;
	if (part && Array.isArray(target.point)) return part.mesh.localToWorld(new THREE.Vector3(...target.point));
	if (part && !settled) return surfaceCache.get(mark.id)?.clone() ?? boxOf(part.mesh).getCenter(new THREE.Vector3());
	if (part) {
		const point = surfacePoint(part);
		surfaceCache.set(mark.id, point.clone());
		return point;
	}
	if (Array.isArray(target?.at)) return new THREE.Vector3(...target.at);
	return null;
};

/** Where a part shows to the camera: its middle as seen, on its surface, rather than inside it. */
const surfacePoint = (part) => {
	const center = boxOf(part.mesh).getCenter(new THREE.Vector3());
	const rect = canvas.getBoundingClientRect();
	const projected = center.clone().project(camera);
	const found = pick(rect.left + ((projected.x + 1) / 2) * rect.width, rect.top + ((1 - projected.y) / 2) * rect.height);
	return found?.part === part ? found.world : center;
};

const pinElements = new Map();
const placePins = ({ settled = true } = {}) => {
	const rect = canvas.getBoundingClientRect();
	const stageRect = stage.getBoundingClientRect();
	for (const [id, element] of pinElements) {
		const entry = kit.state.marks.get(id);
		// At its own view a drawn mark shows its ink and number; the pin is for everywhere else (a comment has no ink).
		// A pin that won't show isn't placed.
		const inked = entry && !thingOf(entry.mark)?.comment && isVisible(entry.mark);
		const world = entry && !inked ? pointOf(entry.mark, { settled }) : null;
		if (!world) {
			element.hidden = true;
			continue;
		}
		const projected = world.clone().project(camera);
		element.hidden = projected.z > 1 || Math.abs(projected.x) > 1.05 || Math.abs(projected.y) > 1.05;
		if (element.hidden) continue;
		const x = rect.left - stageRect.left + ((projected.x + 1) / 2) * rect.width;
		const y = rect.top - stageRect.top + ((1 - projected.y) / 2) * rect.height;
		element.style.left = `${x}px`;
		element.style.top = `${y}px`;
		// Dimmer when another part is between the camera and the pin: worked out once the camera stops, as a large
		// model takes a while to test.
		if (!settled) continue;
		raycaster.set(camera.position, world.clone().sub(camera.position).normalize());
		const nearest = root ? raycaster.intersectObject(root, true).find((one) => one.object.isMesh) : null;
		const own = thingOf(entry.mark)?.thing;
		element.classList.toggle(
			"behind",
			Boolean(nearest && partOf(nearest.object)?.id !== own && nearest.distance < camera.position.distanceTo(world) - bounds.radius * 0.01)
		);
	}
};

const tagParts = () => {
	const byPart = new Map();
	for (const mark of allMarks()) {
		const things = new Set(placesOf(mark).map((one) => one.thing).filter(Boolean));
		for (const thing of things) byPart.set(thing, [...(byPart.get(thing) ?? []), mark]);
	}
	for (const item of partList.children) {
		item.querySelector(".tag")?.remove();
		const marks = byPart.get(item.dataset.id);
		if (!marks) continue;
		const tag = document.createElement("b");
		tag.className = `tag ${marks.every(isResolved) ? "resolved" : marks[0].author}`;
		tag.textContent = marks.every(isResolved) ? "✓" : marks.map((mark) => mark.n).join("·");
		item.append(tag);
	}
};

const partNameOf = (mark) => {
	const target = thingOf(mark);
	return target ? (partsById.get(target.thing)?.name ?? target.thing) : "The view";
};

const cardFor = (mark) => {
	const card = document.createElement("div");
	card.className = `card ${mark.author}${isResolved(mark) ? " resolved" : ""}`;
	card.dataset.id = mark.id;
	const body = document.createElement("div");
	const head = document.createElement("div");
	head.className = "head";
	const num = Object.assign(document.createElement("span"), { className: `num ${mark.author}${isResolved(mark) ? " resolved" : ""}`, textContent: isResolved(mark) ? "✓" : String(mark.n) });
	head.append(num, `${mark.author === "claude" ? "Claude · " : ""}${partNameOf(mark)}`);
	const acts = Object.assign(document.createElement("span"), { className: "acts" });
	if (mark.author === "person") {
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
	const words = mark.note || mark.ink?.label || "";
	if (words) body.append(Object.assign(document.createElement("p"), { className: "note", textContent: words }));
	body.append(Object.assign(document.createElement("p"), { className: words ? "reading" : "note", textContent: mark.reading }));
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
	if (mark.frame) {
		const thumb = Object.assign(document.createElement("img"), { className: "thumb", src: `/frames/${mark.id}.jpg`, alt: "", loading: "lazy" });
		Object.assign(thumb.style, { width: "72px", height: "48px", objectFit: "cover" });
		card.append(thumb);
	} else card.style.gridTemplateColumns = "minmax(0, 1fr)";
	card.append(body);
	return card;
};

/** Every mark, where it shows: a pin on the model, a card beside it. Polled, so it only redraws on a change. */
const drawMarks = () => {
	const all = allMarks();
	let key = `${filter}|${parts.length}`;
	for (const mark of all) key += `|${mark.id} ${mark.n} ${mark.author} ${mark.status} ${mark.note ?? ""} ${mark.answer ?? ""} ${mark.frame ? 1 : 0} ${mark.reading}`;
	if (key === marksDrawn) return;
	marksDrawn = key;
	for (const [id, element] of pinElements) {
		if (!kit.state.marks.has(id)) {
			element.remove();
			pinElements.delete(id);
			surfaceCache.delete(id);
		}
	}
	for (const mark of all) {
		let pin = pinElements.get(mark.id);
		if (!pin) {
			pin = document.createElement("button");
			pin.type = "button";
			pin.addEventListener("click", () => kit.reveal(mark.id));
			pinsLayer.append(pin);
			pinElements.set(mark.id, pin);
		}
		pin.className = `pin3d ${mark.author}${isResolved(mark) ? " resolved" : ""}`;
		pin.textContent = isResolved(mark) ? "✓" : String(mark.n);
		pin.title = `#${mark.n} · ${mark.note || mark.ink?.label || mark.reading}`;
	}
	placePins();
	tagParts();
	const shown = all
		.sort((a, b) => a.n - b.n)
		.filter((mark) => filter === "all" || (filter === "resolved" ? isResolved(mark) : !isResolved(mark)));
	$(".side-head .count").textContent = String(all.length);
	cards.replaceChildren(...shown.map(cardFor));
	$(".empty-list").hidden = all.length > 0;
};
for (const button of document.querySelectorAll(".filter button")) {
	button.addEventListener("click", () => {
		filter = button.dataset.filter;
		for (const one of document.querySelectorAll(".filter button")) one.classList.toggle("on", one === button);
		drawMarks();
	});
}

/** The model as it looks, with the stroke on it when there is one, kept by the hub for Claude to look at. */
const snapshot = (mark, client = null, tool = "pen") =>
	new Promise((done) =>
		requestAnimationFrame(async () => {
			try {
				renderer.render(scene, camera);
				const scale = Math.min(1, 960 / canvas.width);
				const out = document.createElement("canvas");
				out.width = Math.round(canvas.width * scale);
				out.height = Math.round(canvas.height * scale);
				const context = out.getContext("2d");
				context.drawImage(canvas, 0, 0, out.width, out.height);
				if (client?.length) {
					const rect = canvas.getBoundingClientRect();
					const at = (point) => ({ x: ((point.x - rect.left) / rect.width) * out.width, y: ((point.y - rect.top) / rect.height) * out.height });
					context.strokeStyle = kit.colors.person;
					context.lineWidth = Math.max(3, out.width / 240);
					context.lineCap = "round";
					context.lineJoin = "round";
					context.beginPath();
					if (tool === "box") {
						const a = at(client[0]);
						const b = at(client.at(-1));
						context.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
					} else {
						client.forEach((point, index) => {
							const { x, y } = at(point);
							if (index) context.lineTo(x, y);
							else context.moveTo(x, y);
						});
					}
					context.stroke();
				}
				await fetch("/api/frames", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ mark: mark.id, image: out.toDataURL("image/jpeg", 0.86) }),
				});
			} catch {
				// A picture that can't be read leaves the mark in words alone.
			}
			done();
		})
	);

/** A mark's ink belongs to its view: shown there, hidden while the model turns away from it. */
const isVisible = (mark) => {
	if (flight) return false;
	return isAtView(viewOfMark(mark));
};
kit.setVisibility(isVisible);
controls.addEventListener("start", () => {
	hovertip.hidden = true;
	kit.setVisibility(() => false);
});
controls.addEventListener("end", () => {
	setTimeout(() => {
		kit.setVisibility(isVisible);
		kit.relayout();
		placeComposer();
	}, 260);
});

kit.registerSurface(stage, {
	/** A stroke on the model: the parts it goes round, most covered first, from the view it was drawn in. */
	readStroke: ({ tool, points }) => {
		if (!root) return null;
		const client = points.map((point) => ({ x: point.x - scrollX, y: point.y - scrollY }));
		const rect = canvas.getBoundingClientRect();
		const shape = tool === "pen" ? classifyStroke(client) : tool;
		const verb = tool === "pen" ? markVerb(shape, client) : ({ arrow: "pointed at", box: "boxed", text: "wrote on", note: "noted on" }[tool] ?? "marked");
		const pointed = tool === "arrow" || tool === "text" || shape === "tap" || (shape === "line" && !isFlat(client));
		const end = client.at(-1);
		const box = tool === "box" ? strokeBox([client[0], end]) : strokeBox(client);
		const hits = new Map();
		let anchor = null;
		if (pointed) {
			anchor = pick(end.x, end.y);
			if (anchor) hits.set(anchor.part.id, { part: anchor.part, count: 1 });
		} else {
			// Sampled across what the stroke goes round; the pin goes where its middle meets the model, else the first hit.
			const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
			let first = null;
			for (let i = 0; i < 7; i += 1) {
				for (let j = 0; j < 7; j += 1) {
					const found = pick(box.x + (box.width * (i + 0.5)) / 7, box.y + (box.height * (j + 0.5)) / 7);
					if (!found) continue;
					hits.set(found.part.id, { part: found.part, count: (hits.get(found.part.id)?.count ?? 0) + 1 });
					first ??= found;
				}
			}
			anchor = pick(middle.x, middle.y) ?? first;
		}
		const seen = viewNow();
		const where = viewWords(seen);
		const named = [...hits.values()]
			.sort((a, b) => b.count - a.count)
			.slice(0, 4)
			.map(({ part }) => part);
		const region = {
			x: clamp((box.x - rect.left) / rect.width, 0, 1),
			y: clamp((box.y - rect.top) / rect.height, 0, 1),
			width: clamp(box.width / rect.width, 0, 1),
			height: clamp(box.height / rect.height, 0, 1),
		};
		const reading = named.length
			? `${verb} ${named.map((part) => partWords(part).human).join(", ")}, ${where}`
			: `${verb} empty space at ${regionWords(region).replace(/the frame$/, "the view")}, ${where}`;
		const atPoint = anchor ? `; it touches ${anchor.part.name} at (${anchor.world.toArray().map((value) => round(value, 3)).join(", ")})` : "";
		const context = named.length
			? `${verb} ${named.map((part) => partWords(part).context).join("; ")}, ${where}${atPoint}`
			: `${verb} empty space at ${regionWords(region).replace(/the frame$/, "the view")}, ${where}; nearest part: ${nearestPart(end)?.name ?? "none"}`;
		const lead = anchor?.part ?? named[0];
		return {
			kind: shape,
			reading,
			context,
			targets: [
				{
					...(lead ? { thing: lead.id } : {}),
					view: seen,
					...(anchor && anchor.part === lead ? { point: anchor.local.toArray().map((value) => round(value, 5)) } : {}),
					...(anchor ? { at: anchor.world.toArray().map((value) => round(value, 5)) } : {}),
				},
				...named.filter((part) => part !== lead).map((part) => ({ thing: part.id, view: seen })),
			],
			anchor: canvas,
			afterMark: (mark) => snapshot(mark, client, tool),
		};
	},
	/** Claude pointing at a part by its id: framed first when it's a fresh draw, drawn round as it looks now. */
	resolveTarget: async (target, { reveal = false } = {}) => {
		if (!target.thing) return null;
		const part = partNamed(target.thing);
		if (!part) return { ok: false, error: `No part ${target.thing} in this model. The outline lists them.` };
		if (reveal && target.view) await flyTo(target.view);
		else if (reveal) await flyTo(viewOf([part.mesh]));
		const words = partWords(part);
		return {
			ok: true,
			// A comment's mark shows as its pin and the lit part, with no ink of its own.
			drawsItself: Boolean(target.comment),
			element: canvas,
			key: `thing:${part.id}`,
			rects: () => [screenBox(part.mesh)],
			description: { human: words.human, context: `${words.context}, ${viewWords()}` },
			stored: { thing: part.id, view: target.view ?? viewNow(), ...(target.comment ? { comment: true } : {}) },
		};
	},
	/** A mark picked from the list or its pin: the camera turns back to the view it was made from. */
	reveal: async (mark) => {
		const seen = viewOfMark(mark);
		if (seen && !isAtView(seen)) await flyTo(seen);
		else if (!seen) {
			const part = partsById.get(thingOf(mark)?.thing);
			if (part) await flyTo(viewOf([part.mesh]));
		}
		pinElements.get(mark.id)?.animate([{ transform: "scale(1)" }, { transform: "scale(1.6)" }, { transform: "scale(1)" }], { duration: 700, easing: "ease-in-out" });
	},
});

/** The part nearest a point of the screen, for a stroke that missed the model. */
const nearestPart = (point) => {
	let best = null;
	for (const part of parts) {
		const box = screenBox(part.mesh);
		const away = Math.hypot(clamp(point.x, box.x, box.x + box.width) - point.x, clamp(point.y, box.y, box.y + box.height) - point.y);
		if (!best || away < best.away) best = { part, away };
	}
	return best?.part ?? null;
};

/** The model for Claude: its size, its parts with their ids, the view now, and the marks. */
kit.onCommand("outline", async () => {
	if (loadError) return { ok: true, text: `3D model: ${media.title} didn't open. ${loadError}` };
	const lines = [
		`3D model: ${media.title} (.${extension}), ${parts.length} parts, ${parts.reduce((sum, part) => sum + part.triangles, 0).toLocaleString("en")} triangles, ${sizeWords()} units. Seen now ${viewWords()}.`,
		"Parts (point at one with thing:<id>):",
	];
	for (const part of parts.slice(0, 200)) {
		const center = boxOf(part.mesh).getCenter(new THREE.Vector3());
		lines.push(
			`- [thing:${part.id}] mesh ${part.name}${part.materials.length ? ` — material ${part.materials.join(", ")}` : ""}, ${part.triangles.toLocaleString("en")} triangles, centre (${center.toArray().map((value) => round(value, 3)).join(", ")})`
		);
	}
	if (parts.length > 200) lines.push(`- and ${parts.length - 200} more`);
	const marks = allMarks().map((mark) => `#${mark.n} (${mark.author === "claude" ? "Claude's" : "theirs"}) ${mark.context ?? mark.reading}`);
	if (marks.length) lines.push("Marks:", ...marks.map((line) => `- ${line}`));
	return { ok: true, text: lines.join("\n") };
});

// The model re-exported: it loads again, the camera where it was, once the person isn't mid-comment (as a page
// waits before it loads again). A reload asked for while one waits takes its place. The person hears of the wait
// once, and can load it at once: what they picked and typed comes across with it.
let reloadTimer = null;
let reloadWaits = false;
const reloadModel = ({ now = false } = {}) => {
	clearTimeout(reloadTimer);
	reloadTimer = null;
	if (!now && !composer.hidden && composerInput.value.trim()) {
		if (!reloadWaits) {
			kit.toast("The model changed: it loads again once your comment is added or cancelled", {
				action: "Load it now",
				run: () => reloadWaits && reloadModel({ now: true }),
			});
		}
		reloadWaits = true;
		reloadTimer = setTimeout(() => reloadModel(), 400);
		return;
	}
	reloadWaits = false;
	// Loaded from the toast, whose button took the keyboard from the box.
	openModel({ keepView: true, wasTyping: now });
};
kit.onReload(() => reloadModel());

// --- The rest: buttons, keys, and keeping things in place --------------------------------------------------------

const toggleGrid = () => {
	const button = $(".grid");
	button.classList.toggle("on");
	if (grid) grid.visible = button.classList.contains("on");
	requestRender();
};
$(".fit").addEventListener("click", () => frameAll());
$(".grid").addEventListener("click", toggleGrid);
// F fits the model and G shows the grid, here rather than holding a hover: a 3D scene has no hover to hold.
kit.claimKeys?.(["f", "g"]);
kit.addKeys?.("The 3D view", [
	["drag", "Turn the model"],
	["right-drag", "Move it"],
	["scroll", "Zoom"],
	["click a part", "Comment on it (Shift: add it to those picked)"],
	["<kbd>F</kbd>", "Fit the whole model in the view"],
	["<kbd>G</kbd>", "Show or hide the floor grid"],
]);
addEventListener("keydown", (event) => {
	const typing = (node) => node?.isConnected && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.isContentEditable);
	if (event.composedPath().some(typing) || event.metaKey || event.ctrlKey || event.altKey) return;
	const key = event.key.toLowerCase();
	if (key === "f") frameAll();
	if (key === "g") toggleGrid();
	if (event.key === "Escape" && chosen) clearChoice();
});
setInterval(drawMarks, 400);
await openModel();
resize();
