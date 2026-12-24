/**
 * ContextPen's early part: a few lines a page runs before its own scripts, so that a recording knows where in them each
 * element.animate() is called, and one made from the page's start sees the animations that are over before the kit
 * loads. The hub puts it, on one line, at the top of the pages it serves; a page that carries the kit itself can load
 * it first: <script src="http://127.0.0.1:4710/early.js"></script> as the first thing in its <head>.
 *
 * It also keeps the three.js scenes, renderers and AnimationMixers the page makes: three.js announces each to a devtools
 * hook, window.__THREE_DEVTOOLS__, when the hook is there before it. And it can hold the page still while a recording
 * is reviewed: what the page asks of requestAnimationFrame waits, and goes on after. The kit's own frames never go that
 * way: it asks the browser's own requestAnimationFrame, kept here from before the page's scripts (early.frame), so a
 * page that puts its own in its place (an error reporter does, and zone.js) can't have the kit's taken for the page's.
 * And which kind of context each canvas was made with, so a review can paint recorded frames into it.
 *
 * A page that animates without end (particles, a game) stops paying for the stacks after its first 2000 calls,
 * until a recording starts. The hub folds the code below onto one line, so the page's own line numbers stay as they
 * are: it keeps its semicolons and braces, and has no line comments.
 */
(function () {
	if (window.__contextpenEarly) return;
	var early = { stacks: new WeakMap(), seen: null, calls: 0, recording: false, held: null, contexts: new WeakMap() };
	window.__contextpenEarly = early;
	var getContext = HTMLCanvasElement.prototype.getContext;
	HTMLCanvasElement.prototype.getContext = function __contextpenContext(kind) {
		var context = getContext.apply(this, arguments);
		if (context && !early.contexts.has(this)) early.contexts.set(this, String(kind));
		return context;
	};
	var frameNative = window.requestAnimationFrame;
	var cancelNative = window.cancelAnimationFrame;
	var heldId = 0;
	/* The browser's own, for the kit's work: never held, and never by way of what the page puts in their place. */
	early.frame = function __contextpenOwnFrame(callback) {
		return frameNative.call(window, callback);
	};
	early.cancel = function __contextpenOwnCancel(id) {
		return cancelNative.call(window, id);
	};
	/* Whatever comes this way while a review holds the page is the page's: the kit asks early.frame. */
	window.requestAnimationFrame = function __contextpenHold(callback) {
		if (early.held) {
			heldId -= 1;
			early.held.set(heldId, callback);
			return heldId;
		}
		return frameNative.call(window, callback);
	};
	window.cancelAnimationFrame = function __contextpenCancel(id) {
		if (early.held && early.held.delete(id)) return;
		return cancelNative.call(window, id);
	};
	var animate = Element.prototype.animate;
	if (typeof animate === "function") {
		Element.prototype.animate = function __contextpenAnimate() {
			var animation = animate.apply(this, arguments);
			early.calls += 1;
			if (early.calls > 2000 && !early.recording) return animation;
			try {
				early.stacks.set(animation, new Error().stack);
			} catch (error) {
				early.failed = true;
			}
			return animation;
		};
	}
	var three = { scenes: [], renderers: [], mixers: [], pairs: new WeakMap() };
	early.three = three;
	try {
		var devtools = window.__THREE_DEVTOOLS__;
		if (!devtools) {
			devtools = new EventTarget();
			window.__THREE_DEVTOOLS__ = devtools;
		}
		devtools.addEventListener("observe", function (event) {
			var thing = event.detail;
			if (!thing || typeof thing !== "object") return;
			var list = thing.isScene ? three.scenes : thing.domElement && typeof thing.render === "function" ? three.renderers : typeof thing.clipAction === "function" ? three.mixers : null;
			if (list && list.length < 16 && list.indexOf(thing) < 0) list.push(thing);
			if (list === three.renderers && typeof thing.render === "function" && !thing.render.contextpen) {
				var render = thing.render;
				thing.render = function __contextpenRender(scene, camera) {
					var result = render.apply(this, arguments);
					if (scene && scene.isScene && camera && camera.isCamera) {
						var seen = three.pairs.get(this);
						if (!seen) {
							seen = new Map();
							three.pairs.set(this, seen);
						}
						seen.set(scene, { camera: camera, at: performance.now() });
						if (early.afterRender) early.afterRender(scene, camera, this);
					}
					return result;
				};
				thing.render.contextpen = true;
			}
			if (early.onThree) early.onThree(thing);
		});
	} catch (error) {
		early.failed = true;
	}
	var pending = null;
	try {
		pending = sessionStorage.getItem("contextpen-record");
	} catch (error) {
		pending = null;
	}
	if (!pending || typeof document.getAnimations !== "function") return;
	var ready = document.createElement("style");
	ready.setAttribute("data-contextpen", "preparing");
	ready.textContent =
		"html::after{content:'\\25CF  Getting ready to record from the start\\2026';position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483647;padding:6px 14px;border-radius:999px;background:rgba(20,20,22,.88);color:#fff;font:600 12.5px/1.4 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;pointer-events:none}";
	(document.head || document.documentElement).appendChild(ready);
	setTimeout(function () {
		if (ready.parentNode) ready.parentNode.removeChild(ready);
	}, 15000);
	early.seen = new Map();
	var frame = early.frame;
	var look = function (now) {
		if (!early.seen) return;
		var all = document.getAnimations();
		for (var i = 0; i < all.length; i += 1) early.seen.set(all[i], now);
		frame(look);
	};
	frame(look);
})();
