/**
 * three.js scenes in a page, as ContextPen reads them: what's at a point of their canvas (a mark reads "circled the
 * mesh Door"), where a thing is (for Claude's ink), what's in them (Claude's outline), and, while recording, how their
 * objects moved and which animation clips played.
 *
 * three.js announces each scene, renderer and AnimationMixer it makes to a devtools hook, window.__THREE_DEVTOOLS__.
 * early.js sets the hook up before the page's scripts run; the kit sets it up when it loads, for what's made after.
 * Nothing of three.js is needed here: its own objects carry the classes (a camera's position is a Vector3).
 */

/**
 * How much is read at most. `triangles` are tested at one point; `strokeTriangles` at all of a stroke's points
 * together, a few tens of milliseconds' worth, so a stroke over a heavy scene still reads its meshes exactly at
 * many of its points.
 */
const MOST = { objects: 2000, movers: 40, samples: 900, clips: 40, triangles: 200_000, strokeTriangles: 2_000_000, things: 80 };
const DEGREES = 180 / Math.PI;
const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;
const LOOPS = { 2200: "once", 2201: "repeating", 2202: "back and forth" };

/** A sample of an object: [t, position x, y, z, rotation x, y, z (degrees), scale x, y, z]. */
const valuesOf = (object, t) => [
	round(t, 1),
	round(object.position.x),
	round(object.position.y),
	round(object.position.z),
	round(object.rotation.x * DEGREES, 1),
	round(object.rotation.y * DEGREES, 1),
	round(object.rotation.z * DEGREES, 1),
	round(object.scale.x),
	round(object.scale.y),
	round(object.scale.z),
];
const sameValues = (a, b) => a.slice(1).every((value, index) => Math.abs(value - b[index + 1]) < 1e-4);

/** Where a ray from `origin` along `direction` enters a box ({ min, max }), as a distance; null if it misses. */
const rayBox = (origin, direction, box) => {
	let near = -Infinity;
	let far = Infinity;
	for (const axis of ["x", "y", "z"]) {
		if (Math.abs(direction[axis]) < 1e-12) {
			if (origin[axis] < box.min[axis] || origin[axis] > box.max[axis]) return null;
			continue;
		}
		const a = (box.min[axis] - origin[axis]) / direction[axis];
		const b = (box.max[axis] - origin[axis]) / direction[axis];
		near = Math.max(near, Math.min(a, b));
		far = Math.min(far, Math.max(a, b));
	}
	return far >= Math.max(near, 0) ? Math.max(near, 0) : null;
};

/**
 * The nearest triangle a ray hits in a geometry (both sides), as a distance along the ray; null if none. Run for
 * every point of a stroke over every mesh it crosses, so it keeps to plain numbers: positions stored as floats are read
 * from their array, and those interleaved with other data, or stored otherwise, through their getters.
 */
const rayTriangles = (origin, direction, geometry) => {
	const position = geometry.attributes.position;
	const index = geometry.index;
	const count = index ? index.count : position.count;
	const ids = index ? index.array : null;
	// Floats as they are; a half float (kept as its bits) or a normalized integer has to be decoded.
	const plain = !position.isInterleavedBufferAttribute && position.array instanceof Float32Array ? position.array : null;
	const stride = position.itemSize ?? 3;
	const ox = origin.x;
	const oy = origin.y;
	const oz = origin.z;
	const dx = direction.x;
	const dy = direction.y;
	const dz = direction.z;
	let nearest = null;
	for (let i = 0; i + 2 < count; i += 3) {
		const a = ids ? ids[i] : i;
		const b = ids ? ids[i + 1] : i + 1;
		const c = ids ? ids[i + 2] : i + 2;
		let ax, ay, az, bx, by, bz, cx, cy, cz;
		if (plain) {
			ax = plain[a * stride];
			ay = plain[a * stride + 1];
			az = plain[a * stride + 2];
			bx = plain[b * stride];
			by = plain[b * stride + 1];
			bz = plain[b * stride + 2];
			cx = plain[c * stride];
			cy = plain[c * stride + 1];
			cz = plain[c * stride + 2];
		} else {
			ax = position.getX(a);
			ay = position.getY(a);
			az = position.getZ(a);
			bx = position.getX(b);
			by = position.getY(b);
			bz = position.getZ(b);
			cx = position.getX(c);
			cy = position.getY(c);
			cz = position.getZ(c);
		}
		// Möller–Trumbore: the edges from a, and how far along each the ray meets the triangle's plane.
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cx - ax;
		const e2y = cy - ay;
		const e2z = cz - az;
		const px = dy * e2z - dz * e2y;
		const py = dz * e2x - dx * e2z;
		const pz = dx * e2y - dy * e2x;
		const det = e1x * px + e1y * py + e1z * pz;
		if (det > -1e-12 && det < 1e-12) continue;
		const inverse = 1 / det;
		const sx = ox - ax;
		const sy = oy - ay;
		const sz = oz - az;
		const u = (sx * px + sy * py + sz * pz) * inverse;
		if (u < 0 || u > 1) continue;
		const qx = sy * e1z - sz * e1y;
		const qy = sz * e1x - sx * e1z;
		const qz = sx * e1y - sy * e1x;
		const v = (dx * qx + dy * qy + dz * qz) * inverse;
		if (v < 0 || u + v > 1) continue;
		const distance = (e2x * qx + e2y * qy + e2z * qz) * inverse;
		if (distance > 1e-9 && (nearest === null || distance < nearest)) nearest = distance;
	}
	return nearest;
};

/**
 * Watches the page's three.js scenes. `early` is what early.js keeps; `describe` names an element as the kit does;
 * `held`, when given, says whether the page is held for a review (where early.js runs, it says so itself).
 */
export const createThreeWatch = ({ early = null, describe, held = null }) => {
	const heldNow = () => Boolean(early?.held) || Boolean(held?.());
	const three = early?.three ?? { scenes: [], renderers: [], mixers: [] };
	const note = (thing) => {
		if (!thing || typeof thing !== "object") return;
		const list = thing.isScene ? three.scenes : thing.domElement && typeof thing.render === "function" ? three.renderers : typeof thing.clipAction === "function" ? three.mixers : null;
		if (list && list.length < 16 && !list.includes(thing)) list.push(thing);
		if (list === three.renderers) patch(thing);
	};
	if (!early?.three && typeof window !== "undefined") {
		try {
			window.__THREE_DEVTOOLS__ ??= new EventTarget();
			window.__THREE_DEVTOOLS__.addEventListener("observe", (event) => note(event.detail));
		} catch {
			// A page that set the hook up as something else: its scenes are only what it says itself.
		}
	} else if (early) early.onThree = note;

	// --- What each renderer draws: its scene and camera, as seen in its render() calls -----------------------------------

	// early.js notes what each renderer draws from its first frame; without it, from when the kit loads.
	const pairs = three.pairs ?? new WeakMap();
	const patched = new WeakSet();
	let session = null;
	if (early) early.afterRender = (scene, camera, renderer) => session && sample(scene, camera, renderer);
	const patch = (renderer) => {
		if (patched.has(renderer) || typeof renderer.render !== "function" || renderer.render.contextpen) return;
		patched.add(renderer);
		const render = renderer.render;
		renderer.render = function __contextpenRender(scene, camera) {
			const result = render.apply(this, arguments);
			if (scene?.isScene && camera?.isCamera) {
				let seen = pairs.get(this);
				if (!seen) pairs.set(this, (seen = new Map()));
				seen.set(scene, { camera, at: performance.now() });
				if (session) sample(scene, camera, this);
			}
			return result;
		};
	};
	for (const renderer of three.renderers) patch(renderer);

	const sizeOf = (scene) => {
		let count = 0;
		scene.traverse(() => {
			count += 1;
		});
		return count;
	};
	/**
	 * The scenes a renderer drew in its last frame, with their cameras, in the order it first drew them: a frame's
	 * passes (the scene, a heads-up layer over it) are drawn in one go, well within 50 ms of each other.
	 */
	const lastFrameOf = (seen) => {
		let last = -Infinity;
		for (const { at } of seen.values()) last = Math.max(last, at);
		return [...seen].filter(([, { at }]) => last - at <= 50).map(([scene, { camera }]) => ({ scene, camera }));
	};
	/**
	 * A renderer's scene and camera: of those it drew lately, the biggest scene (a post-process quad isn't the scene).
	 * Lately is the last moment and a half, or, for a page that draws only when something changes, its last frame:
	 * not the first scene it ever drew, which a page that has moved on to another may never draw again.
	 */
	const mainOf = (renderer) => {
		const seen = pairs.get(renderer);
		// Nothing drawn yet (a page out of sight gets no frames): the scene made last, and a camera in it.
		if (!seen) {
			const scene = three.scenes.at(-1);
			let camera = null;
			scene?.traverse((object) => {
				if (!camera && object.isCamera) camera = object;
			});
			return scene && camera ? { scene, camera, size: sizeOf(scene) } : null;
		}
		const now = performance.now();
		const lately = [...seen].filter(([, { at }]) => now - at <= 1500).map(([scene, { camera }]) => ({ scene, camera }));
		let best = null;
		for (const { scene, camera } of lately.length ? lately : lastFrameOf(seen)) {
			const size = sizeOf(scene);
			if (!best || size > best.size) best = { scene, camera, size };
		}
		return best;
	};
	const rendererOf = (canvas) => three.renderers.find((renderer) => renderer.domElement === canvas) ?? null;

	// --- Things: named, found at a point, located on the canvas -------------------------------------------------------------

	const unique = new WeakMap();
	/** An object's id for Claude to point back with: its name when no other object in the scene has it. */
	const idOf = (object, scene) => {
		if (!object.name) return `three-${object.id}`;
		let names = unique.get(scene);
		if (!names || names.at < performance.now() - 2000) {
			const counts = new Map();
			scene.traverse((one) => one.name && counts.set(one.name, (counts.get(one.name) ?? 0) + 1));
			names = { counts, at: performance.now() };
			unique.set(scene, names);
		}
		return names.counts.get(object.name) === 1 ? object.name : `three-${object.id}`;
	};
	const kindOf = (object) => (object.isMesh ? "mesh" : object.isCamera ? "camera" : object.isLight ? "light" : object.isPoints ? "points" : object.isLine ? "line" : object.isGroup ? "group" : String(object.type ?? "object").toLowerCase());
	const thingOf = (object, scene) => {
		const path = [];
		for (let parent = object.parent; parent && !parent.isScene && path.length < 4; parent = parent.parent) if (parent.name) path.unshift(parent.name);
		const material = Array.isArray(object.material) ? object.material[0] : object.material;
		const world = object.getWorldPosition?.(object.position.clone());
		const detail = [
			path.length ? `in ${path.join(" › ")}` : "",
			material?.name ? `material ${material.name}` : "",
			world ? `at x ${round(world.x, 2)}, y ${round(world.y, 2)}, z ${round(world.z, 2)}` : "",
		].filter(Boolean);
		const shape = String(object.geometry?.type ?? "").replace(/(Buffer)?Geometry$/, "");
		const name = object.name || (object.isMesh ? `unnamed ${shape || "mesh"}` : String(object.type ?? "object"));
		return { id: idOf(object, scene), name, kind: kindOf(object), detail: detail.join("; ") };
	};

	/**
	 * The object at a point of a canvas (CSS pixels from its top left): the nearest a ray from the camera hits.
	 * `budget` ({ triangles }) is how many triangles are left to test, shared by every point of a stroke: once it's
	 * spent, a mesh is hit where its box is.
	 */
	const objectAt = (canvas, x, y, budget = { triangles: MOST.triangles }) => {
		const renderer = rendererOf(canvas);
		const main = renderer ? mainOf(renderer) : null;
		if (!main) return null;
		const { scene, camera } = main;
		const box = canvas.getBoundingClientRect();
		if (!box.width || !box.height) return null;
		const ndcX = (x / box.width) * 2 - 1;
		const ndcY = -((y / box.height) * 2 - 1);
		const Vector = camera.position.constructor;
		const origin = new Vector(ndcX, ndcY, -1).unproject(camera);
		const direction = new Vector(ndcX, ndcY, 1).unproject(camera).sub(origin).normalize();
		let best = null;
		scene.traverseVisible((object) => {
			if (!object.isMesh || !object.geometry?.attributes?.position) return;
			const geometry = object.geometry;
			if (!geometry.boundingBox) geometry.computeBoundingBox?.();
			const bounds = object.isInstancedMesh ? (object.boundingBox ?? (object.computeBoundingBox?.(), object.boundingBox)) : geometry.boundingBox;
			if (!bounds) return;
			const inverse = object.matrixWorld.clone().invert();
			const localOrigin = origin.clone().applyMatrix4(inverse);
			const localDirection = origin.clone().add(direction).applyMatrix4(inverse).sub(localOrigin).normalize();
			const entry = rayBox(localOrigin, localDirection, bounds);
			if (entry === null) return;
			// A box hit, then the triangles, where the budget has room for them and they are where they're stored (not
			// bent by bones or morphs).
			const tris = Math.floor((geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3);
			let distance = entry;
			let exact = false;
			const readable = typeof geometry.attributes.position.getX === "function";
			if (readable && !object.isSkinnedMesh && !object.isInstancedMesh && !geometry.morphAttributes?.position?.length && tris <= budget.triangles) {
				budget.triangles -= tris;
				const hit = rayTriangles(localOrigin, localDirection, geometry);
				if (hit === null) return;
				distance = hit;
				exact = true;
			}
			const point = localOrigin.clone().add(localDirection.clone().multiplyScalar(distance)).applyMatrix4(object.matrixWorld);
			const far = point.distanceTo(origin);
			if (!best || (exact && !best.exact) || (exact === best.exact && far < best.far)) best = { object, far, exact };
		});
		return best ? { object: best.object, scene } : null;
	};

	/** Where an object is on its canvas, in CSS pixels from the canvas's top left: its box's corners, projected. */
	const boxOf = (object, camera, canvas) => {
		const Vector = camera.position.constructor;
		const geometry = object.geometry;
		if (geometry && !geometry.boundingBox) geometry.computeBoundingBox?.();
		const bounds = geometry?.boundingBox;
		const corners = bounds
			? [0, 1, 2, 3, 4, 5, 6, 7].map((n) => new Vector(n & 1 ? bounds.max.x : bounds.min.x, n & 2 ? bounds.max.y : bounds.min.y, n & 4 ? bounds.max.z : bounds.min.z).applyMatrix4(object.matrixWorld))
			: [object.getWorldPosition(new Vector())];
		const box = canvas.getBoundingClientRect();
		const seen = corners.map((corner) => corner.project(camera)).filter((p) => p.z >= -1 && p.z <= 1);
		if (!seen.length) return null;
		const xs = seen.map((p) => ((p.x + 1) / 2) * box.width);
		const ys = seen.map((p) => ((1 - p.y) / 2) * box.height);
		const x = Math.min(...xs);
		const y = Math.min(...ys);
		const pad = bounds ? 0 : 12;
		return { x: x - pad, y: y - pad, width: Math.max(...xs) - x + pad * 2, height: Math.max(...ys) - y + pad * 2 };
	};

	const findById = (scene, id) => {
		let found = null;
		scene.traverse((object) => {
			if (!found && idOf(object, scene) === id) found = object;
		});
		return found;
	};

	/** The canvas hook, as a page could give it (window.contextpen), for the canvases three.js draws on. */
	const hook = {
		/** What's at a point; `budget` ({ triangles }), when given, is shared with the other points of the stroke. */
		describe: (x, y, canvas, budget) => {
			const found = objectAt(canvas, x, y, budget && Number.isFinite(budget.triangles) ? budget : undefined);
			return found ? thingOf(found.object, found.scene) : null;
		},
		locate: (id, canvas) => {
			const main = rendererOf(canvas) ? mainOf(rendererOf(canvas)) : null;
			const object = main ? findById(main.scene, String(id)) : null;
			return object ? boxOf(object, main.camera, canvas) : null;
		},
		things: (canvas) => {
			const main = rendererOf(canvas) ? mainOf(rendererOf(canvas)) : null;
			if (!main) return [];
			const named = [];
			const unnamed = [];
			main.scene.traverseVisible((object) => {
				if (!object.isMesh && !object.isLight && !object.isGroup) return;
				if (object.isGroup && !object.name) return;
				(object.name ? named : unnamed).push(object);
			});
			return [...named, ...unnamed].slice(0, MOST.things).map((object) => thingOf(object, main.scene));
		},
	};

	/**
	 * Draws a canvas's scene again as it was last drawn, in the same task as a picture is taken of it: a page that draws
	 * only when something changes leaves its canvas cleared once it's been shown. What's drawn shows on the page too, so
	 * only where one pass makes the frame as it was: one scene, cleared first, over the whole canvas. A frame of passes
	 * (a heads-up layer over the scene, views side by side) would come out as one of its parts, and one the page clears
	 * itself without its background. Not while a recording is reviewed, when what the canvas shows is the recording's
	 * frames, nor where the canvas keeps what was drawn. Says whether it drew.
	 */
	const rerender = (canvas) => {
		if (heldNow()) return false;
		const renderer = rendererOf(canvas);
		const seen = renderer ? pairs.get(renderer) : null;
		if (!seen) return false;
		try {
			if (renderer.getContext?.()?.getContextAttributes?.()?.preserveDrawingBuffer) return false;
			if (renderer.autoClear === false || renderer.autoClearColor === false) return false;
			if (renderer.getScissorTest?.() || renderer.getRenderTarget?.()) return false;
			const frame = lastFrameOf(seen);
			if (frame.length !== 1) return false;
			renderer.render(frame[0].scene, frame[0].camera);
			return true;
		} catch {
			// A lost context, or a scene the page has taken apart.
			return false;
		}
	};

	// --- Recording: how objects moved, and the clips that played --------------------------------------------------------

	const sample = (scene, camera, renderer) => {
		const now = performance.now();
		if (now - (session.last.get(scene) ?? -Infinity) < 8) return;
		session.last.set(scene, now);
		const t = now - session.t0;
		let visited = 0;
		const read = (object) => {
			const values = valuesOf(object, t);
			let entry = session.objects.get(object);
			if (!entry) {
				session.objects.set(object, { object, scene, renderer, prev: values, samples: null });
				return;
			}
			if (!entry.samples) {
				if (sameValues(values, entry.prev) || session.movers >= MOST.movers) {
					entry.prev = values;
					return;
				}
				session.movers += 1;
				entry.samples = [entry.prev];
			}
			if (entry.samples.length < MOST.samples && !sameValues(values, entry.samples.at(-1))) entry.samples.push(values);
			entry.prev = values;
		};
		scene.traverse((object) => {
			visited += 1;
			if (visited <= MOST.objects) read(object);
		});
		if (!camera.parent) read(camera);
		for (const mixer of three.mixers) {
			for (const action of mixer._actions ?? []) {
				if (!action.isRunning?.()) continue;
				const known = session.clips.get(action);
				if (known) known.to = t;
				else if (session.clips.size < MOST.clips) session.clips.set(action, { action, mixer, from: t, to: t });
			}
		}
	};

	const start = ({ t0 }) => {
		for (const renderer of three.renderers) patch(renderer);
		session = { t0, objects: new Map(), movers: 0, clips: new Map(), last: new WeakMap() };
	};

	/** Stops; what moved in the scenes and the clips that played, as plain data for the trace (null if nothing did). */
	const stop = () => {
		if (!session) return null;
		const done = session;
		session = null;
		const canvasOf = (renderer) => (renderer?.domElement ? describe(renderer.domElement).selector : null);
		const objects = [...done.objects.values()]
			.filter((entry) => entry.samples?.length > 1)
			.map((entry) => ({ ...thingOf(entry.object, entry.scene), canvas: canvasOf(entry.renderer), samples: entry.samples }));
		const clips = [...done.clips.values()].map(({ action, mixer, from, to }) => {
			const clip = action.getClip?.();
			const root = action.getRoot?.() ?? mixer.getRoot?.();
			return {
				name: clip?.name || "unnamed",
				root: root?.name || (root?.isScene ? "the scene" : "an unnamed object"),
				duration: round((clip?.duration ?? 0) * 1000, 0),
				loop: LOOPS[action.loop] ?? "repeating",
				timeScale: round(action.timeScale ?? 1, 2),
				from: round(from, 1),
				to: round(to, 1),
			};
		});
		return objects.length || clips.length ? { objects, clips } : null;
	};

	return {
		hook,
		hookFor: (canvas) => (rendererOf(canvas) ? hook : null),
		/** A stroke's budget of triangles to test, to share between its points. */
		budget: () => ({ triangles: MOST.strokeTriangles }),
		rerender,
		start,
		stop,
		scenes: () => three.scenes.length,
		renderers: () => three.renderers.length,
	};
};
