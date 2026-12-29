/**
 * ContextPen's canvas: an Excalidraw whiteboard the person and Claude share.
 *
 * The person draws, writes and connects things as in Excalidraw. Every thing gets a short id (r3, a1) that
 * Claude reads and names. The canvas is saved to its file through the hub as it changes, and what the person
 * changed since Claude last looked waits for their next message, or goes now with Send.
 *
 * Claude works on it by command: it adds shapes, notes, text, frames and arrows (placed by what they're next
 * to, not by guessed coordinates), changes and removes them, drafts a whole diagram from Mermaid, and draws its
 * own ink on things: a pencil that circles, underlines or ticks, as on any page.
 */
import {
	CaptureUpdateAction,
	Excalidraw,
	Fragment,
	MainMenu,
	WelcomeScreen,
	convertToExcalidrawElements,
	createElement as h,
	createRoot,
	exportToBlob,
	getVisibleSceneBounds,
	hashElementsVersion,
	newElementWith,
	reconcileElements,
	restoreElements,
	sceneCoordsToViewportCoords,
	useEffect,
	useRef,
	useState,
} from "/vendor/excalidraw/excalidraw.js";

import { arrowBetween, centerOf, densify, inkStroke, seedOf, spline, unionBox } from "/engine.js";
import { assignRefs, boxOf, indexScene, needsRef, penData, refOf } from "/canvas-words.js";
import { ORBIT_CSS, ORBIT_PATHS, swingOrbit } from "/orbit.js";

const board = new URLSearchParams(location.search).get("board");
/** This page's name on the hub's line, so its own saves don't come back to it. */
const CLIENT = Math.random().toString(36).slice(2, 10);
const INK = "#f52a65";
const INK_TEXT = "#c4234f";

/** ContextPen's mark in the corner: Claude's arc circles while Claude works, and swings once when the canvas reaches it. */
document.head.append(Object.assign(document.createElement("style"), { textContent: ORBIT_CSS }));
const SEND = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5.5"/><path d="M6.5 11L12 5.5l5.5 5.5"/></svg>`;
/** Send's keys as this computer writes them: ⌘↵ on a Mac, Ctrl+↵ elsewhere. */
const SEND_KEYS = /mac|iphone|ipad|ipod/i.test(navigator.userAgentData?.platform || navigator.platform || "") ? "⌘↵" : "Ctrl+↵";

/** A request to the hub: its JSON answer with the HTTP status, or `offline` when the hub can't be reached. */
const ask = (path, init) =>
	fetch(path, init).then(
		(response) => response.json().then((json) => ({ ...json, status: response.status }), () => ({ status: response.status })),
		() => ({ offline: true })
	);
/** The same, sending JSON: a POST, or a PUT for a save. */
const post = (path, body, method = "POST") => ask(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

const opening = document.querySelector(".loading");
/**
 * The page's line while the canvas isn't open, as text: a file's name with markup in it stays a name. A screen
 * reader reads it out as it changes, so the same words aren't put up again while the page waits.
 */
const openingSays = (words) => {
	if (opening.textContent === words) return;
	opening.replaceChildren(Object.assign(document.createElement("p"), { textContent: words }));
};
/** Says why the canvas isn't open yet, and waits: with `again`, till Try again is pressed, else two seconds. */
const notOpen = (words, again = false) =>
	new Promise((resolve) => {
		openingSays(words);
		if (!again) {
			setTimeout(resolve, 2000);
			return;
		}
		const button = Object.assign(document.createElement("button"), { type: "button", textContent: "Try again" });
		button.addEventListener("click", () => {
			openingSays("Opening the canvas…");
			resolve();
		});
		opening.append(button);
		button.focus();
	});

/**
 * The canvas as the hub has it. A hub that can't be reached (stopping, starting again) is asked every two
 * seconds, and the canvas opens when it answers; one that can't give it says why, with Try again.
 */
const loaded = await (async () => {
	for (;;) {
		const answer = await ask(`/api/canvas/${board}`);
		if (answer.board && answer.scene) return answer;
		if (answer.status === 404) return null;
		if (answer.offline) await notOpen("Can't reach the ContextPen hub. The canvas opens as soon as it's back.");
		else await notOpen(`Couldn't open the canvas: ${String(answer.error ?? `the hub answered ${answer.status}`).replace(/\.$/, "")}.`, true);
	}
})();
if (!loaded) {
	openingSays("No such canvas. Open one from Claude's side: contextpen open canvas");
	throw new Error("No canvas.");
}
document.title = `${loaded.board.title} · ContextPen`;

/** What the page knows, beside the scene: the hub, Claude, and the person's unsent changes. */
const live = {
	api: null,
	connected: false,
	claude: { listening: false, working: false },
	/** The canvas's mark while it waits for Claude: what the person changed. */
	pending: null,
	sending: false,
	busy: 0,
	/** Whether Excalidraw has its phone layout, where the bar floats instead of sitting in the tool row. */
	mobile: false,
	counters: { ...(loaded.counters ?? {}) },
	/** What Claude changed since the last save, which the hub keeps out of the person's changes. */
	claudeTouched: new Set(),
};
const watchers = new Set();
const notify = () => {
	for (const watcher of watchers) watcher();
};

// --- A toast, and Claude's pencil over the canvas ------------------------------------------------------------

/** The focus back on the canvas: Excalidraw hears its keys only while it has the focus. */
const focusCanvas = () => document.querySelector(".excalidraw-container")?.focus({ preventScroll: true });

const toastEl = document.querySelector(".contextpen-toast");
let toastTimer = null;
/** An offer that waits for the person's answer (Restore): it comes back once a toast put over it is done. */
let standing = null;

/**
 * Puts a toast up: its words, then a button for each thing it offers. A button pressed, or one going with the toast
 * it was in, gives the focus back to the canvas, whose keys would otherwise stop with it.
 */
const showToast = (shown) => {
	if (toastEl.contains(document.activeElement)) focusCanvas();
	toastEl.textContent = shown.words;
	for (const action of shown.actions) {
		const button = Object.assign(document.createElement("button"), { type: "button", textContent: action.label });
		button.addEventListener("click", () => {
			if (standing === shown) standing = null;
			clearTimeout(toastTimer);
			toastDone();
			action.run();
		});
		toastEl.append(" · ", button);
	}
	toastEl.classList.toggle("claude", shown.claude);
	toastEl.classList.add("on");
};

/** The toast goes, and a standing offer comes back in its place. A hidden toast's buttons aren't reached by Tab. */
const toastDone = () => {
	if (standing) return showToast(standing);
	toastEl.classList.remove("on");
	if (toastEl.contains(document.activeElement)) focusCanvas();
	for (const button of toastEl.querySelectorAll("button")) button.tabIndex = -1;
};

/**
 * A line at the foot of the canvas for a while, with a button after the words for each of its `actions` (Show,
 * Restore). One that `stays` is an offer: it waits for its answer, and comes back after any toast put over it.
 */
const toast = (words, { claude = false, ms = 2600, actions = [], stays = false } = {}) => {
	const shown = { words, claude, actions };
	if (stays) standing = shown;
	clearTimeout(toastTimer);
	showToast(shown);
	if (!stays) toastTimer = setTimeout(toastDone, ms);
};

const pencilLayer = document.querySelector(".contextpen-pencil");
pencilLayer.innerHTML = `<g class="pencil" opacity="0" style="transition: opacity 220ms ease"><g transform="rotate(-38)">
	<g opacity="0.18" transform="translate(3 4)"><path d="M0 0 L11 -5 L50 -5 L50 5 L11 5 Z" fill="#000"/></g>
	<path d="M0 0 L11 -5 L11 5 Z" fill="#f2d3b0"/><path d="M0 0 L4 -1.8 L4 1.8 Z" fill="#29292b"/>
	<rect x="11" y="-5" width="33" height="10" rx="1.2" fill="${INK}"/><rect x="11" y="-5" width="33" height="3.3" fill="#f7768e"/>
	<rect x="44" y="-5" width="5" height="10" fill="#b8b2a6"/><rect x="49" y="-5" width="6" height="10" rx="2.2" fill="#ef9f9a"/>
</g></g>`;
const pencil = pencilLayer.querySelector(".pencil");
let pencilRest = null;
/** The pencil's tip at a point of the canvas. */
const pencilAt = (point) => {
	const appState = live.api.getAppState();
	const { x, y } = sceneCoordsToViewportCoords({ sceneX: point.x, sceneY: point.y }, appState);
	clearTimeout(pencilRest);
	pencil.setAttribute("opacity", "1");
	pencil.setAttribute("transform", `translate(${x} ${y})`);
};
const restPencil = () => {
	clearTimeout(pencilRest);
	pencilRest = setTimeout(() => pencil.setAttribute("opacity", "0"), 1200);
};

/** A ring that spreads from a point and goes: Claude pointing, with nothing left behind. */
const ring = (point) => {
	const appState = live.api.getAppState();
	const { x, y } = sceneCoordsToViewportCoords({ sceneX: point.x, sceneY: point.y }, appState);
	for (const delay of [0, 260]) {
		const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		circle.setAttribute("cx", String(x));
		circle.setAttribute("cy", String(y));
		circle.setAttribute("fill", "none");
		circle.setAttribute("stroke", INK);
		circle.setAttribute("stroke-width", "2.5");
		pencilLayer.append(circle);
		circle.animate(
			[
				{ r: "6px", opacity: 1 },
				{ r: "34px", opacity: 0 },
			],
			{ duration: 700, delay, easing: "ease-out", fill: "both" }
		).finished.then(() => circle.remove());
	}
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
/** Steps an animation a frame at a time; a hidden page gets no frames, so it finishes at once. */
const frames = (ms, step) =>
	new Promise((resolve) => {
		if (document.hidden) {
			step(1);
			resolve();
			return;
		}
		const start = performance.now();
		const tick = (now) => {
			const t = Math.min(1, (now - start) / ms);
			step(t);
			if (t < 1 && !document.hidden) requestAnimationFrame(tick);
			else {
				if (t < 1) step(1);
				resolve();
			}
		};
		requestAnimationFrame(tick);
	});

// --- The scene ----------------------------------------------------------------------------------------------------

const scene = () => live.api.getSceneElementsIncludingDeleted();
const alive = () => scene().filter((element) => !element.isDeleted);

/** Puts elements in the scene as Claude's doing: a collaborator's change, not a step of the person's undo. */
const commit = (elements) => live.api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });

/** Replaces some elements by id, each through `change`, which answers the new element or null to leave it. */
const patch = (changes) => {
	commit(scene().map((element) => (changes.has(element.id) ? (changes.get(element.id)(element) ?? element) : element)));
};

/** An element's customData with ContextPen's part changed, kept under the plugin's own name from now on. */
const withPenData = (element, more) => {
	const { inkwell: _earlier, ...rest } = element.customData ?? {};
	return { ...rest, contextpen: { ...penData(element), ...more } };
};

/** Whether the person is in the middle of something (a drag, a resize, typing): saves and ids wait for them. */
const isBusy = (appState) =>
	appState.cursorButton === "down" ||
	Boolean(appState.newElement || appState.resizingElement || appState.editingTextElement || appState.multiElement || appState.selectedElementsAreBeingDragged);

/**
 * Waits, a few seconds at most, for the person to finish what they're doing, so Claude's command doesn't land
 * in the middle of their drag. Commands run one at a time, so this holds up Claude's work, never the person's.
 */
const idle = async (ms = 4000) => {
	const end = performance.now() + ms;
	while (live.api && (isBusy(live.api.getAppState()) || loading()) && performance.now() < end) await sleep(60);
};

/** The elements the person is working on right now: replacing one mid-gesture would leave their drag on a stale copy. */
const inHand = (appState) => {
	const ids = new Set([appState.newElement?.id, appState.multiElement?.id, appState.resizingElement?.id, appState.editingTextElement?.id].filter(Boolean));
	if (appState.selectedElementsAreBeingDragged) {
		for (const [id, selected] of Object.entries(appState.selectedElementIds ?? {})) if (selected) ids.add(id);
	}
	return ids;
};

/** Gives each element an id Claude can say (r3), and a copy a new one; answers whether it had to. */
const ensureRefs = () => {
	const { given, counters } = assignRefs(scene(), live.counters, { skip: inHand(live.api.getAppState()) });
	live.counters = counters;
	if (given.size === 0) return false;
	patch(new Map([...given].map(([id, ref]) => [id, (element) => newElementWith(element, { customData: withPenData(element, { ref }) })])));
	return true;
};

// --- Saving through the hub ---------------------------------------------------------------------------------------

/**
 * What the file holds, as far as this tab knows: the scene's signature at its last save (or as it loaded), its
 * pictures, the view the hub has, and each element's version there, which tells this tab's unsaved edits apart.
 */
const saved = { sig: null, files: new Set(), view: "", versions: new Map() };
/**
 * The pictures a scene's live elements use. The file keeps these and no others, so `saved.files` is only ever what the
 * hub says the file holds (`held`), and a save sends each picture in use that isn't among them: one deleted and
 * brought back goes again, with its element.
 */
const usedFiles = (elements) => new Set(elements.filter((element) => element && !element.isDeleted && element.fileId).map((element) => element.fileId));
let saving = Promise.resolve();
/** Why the last save failed, as the person was told: told once, until it saves or fails another way. */
let failure = null;
const OFFLINE = "Can't reach the ContextPen hub: the canvas stays in this tab and saves when it's back";
/** A canvas in no project reaches no session: the home page is where it's given one. */
const NO_PROJECT = "This canvas isn't in a project yet: choose its project on the ContextPen home page";
let retryTimer = null;

const signature = () => `${hashElementsVersion(scene())}:${Object.keys(live.api.getFiles()).length}`;
const versionsOf = (elements) => new Map(elements.map((element) => [element.id, element.version]));
/** Whether the file's scene is in yet: until it is, the scene is empty, and never saved over the file. */
const loading = () => !live.api || live.api.getAppState().isLoading;
let sceneLoaded = null;
/** Once the file's scene is in: what waits for it goes then, in the order it came. */
const whenLoaded = () =>
	(sceneLoaded ??= new Promise((resolve) => {
		const wait = () => (loading() ? setTimeout(wait, 100) : resolve());
		wait();
	}));
/** Whether this tab has changes its file doesn't. */
const unsaved = () => !loading() && signature() !== saved.sig;

// The unsaved scene, kept in this tab's session while a save can't go through, so a reload doesn't lose it.
const BACKUP = `contextpen:canvas:${board}`;
/** What the session kept, as elements: a scene this tab hadn't saved when it last unloaded. */
const readBackup = () => {
	try {
		const kept = JSON.parse(sessionStorage.getItem(BACKUP) ?? "null");
		return Array.isArray(kept?.elements) ? kept.elements : null;
	} catch {
		return null;
	}
};
/**
 * What this tab couldn't save before it last reloaded, until the person says whether to have it back
 * (offerRestore): read before this load saves anything, and kept through every backup and save till they do.
 */
let unanswered = readBackup();
/** Two scenes as one, by element id, the newer copy of each thing winning, as a Restore takes them. */
const newerOf = (older, newer) => {
	const merged = new Map(older.map((element) => [element.id, element]));
	for (const element of newer) if ((merged.get(element.id)?.version ?? -1) <= element.version) merged.set(element.id, element);
	return [...merged.values()];
};
/** Whether the session holds this tab's own scene, beyond what's on offer. */
let backedUp = false;
const backup = () => {
	try {
		sessionStorage.setItem(BACKUP, JSON.stringify({ at: Date.now(), elements: unanswered ? newerOf(unanswered, scene()) : scene() }));
		backedUp = true;
	} catch {
		// Storage full or blocked: the canvas stays in this tab while it's open.
	}
};
/** After a clean save: this tab's scene is in its file, and only what's still on offer stays kept. */
const dropBackup = () => {
	if (unanswered && !backedUp) return;
	try {
		if (unanswered) sessionStorage.setItem(BACKUP, JSON.stringify({ at: Date.now(), elements: unanswered }));
		else sessionStorage.removeItem(BACKUP);
		backedUp = false;
	} catch {
		// Nothing kept.
	}
};
/** What's kept once the person answers the offer, or there's nothing in it: this tab's own scene, if it isn't saved. */
const keepUnsaved = () => (unsaved() ? backup() : dropBackup());

/** What the person is looking at and has selected, in the canvas's coordinates. */
const viewOf = (appState) => {
	const zoom = appState.zoom?.value ?? 1;
	return {
		selected: Object.keys(appState.selectedElementIds ?? {}).filter((id) => appState.selectedElementIds[id]),
		x: Math.round(-appState.scrollX),
		y: Math.round(-appState.scrollY),
		width: Math.round(appState.width / zoom),
		height: Math.round(appState.height / zoom),
		zoom: Math.round(zoom * 100) / 100,
	};
};

/**
 * Another tab's save, or the file changed by something else (Claude's own edit, git): either way, what the file holds
 * now. Another tab's scene is merged in, the newer copy of each thing winning; a file changed outside replaces the
 * scene, except what this tab changed since it last saved. When the result is what the file holds, the tab is saved;
 * when it has more (an edit still waiting to save), its next save writes both.
 */
const takeScene = ({ elements, files, external, held }) => {
	if (files) {
		live.api.addFiles(Object.values(files));
		for (const id of Object.keys(files)) saved.files.add(id);
	}
	// The pictures the file holds now, as the hub says: one that another tab's save dropped isn't saved here either.
	if (Array.isArray(held)) saved.files = new Set(held);
	const inFile = versionsOf(elements);
	let next;
	if (external) {
		const fromFile = restoreElements(elements, null);
		const mine = new Map(scene().filter((element) => saved.versions.get(element.id) !== element.version).map((element) => [element.id, element]));
		next = [...fromFile.map((element) => mine.get(element.id) ?? element), ...[...mine.values()].filter((element) => !inFile.has(element.id))];
		if ([...mine.values()].some((element) => !element.isDeleted || inFile.has(element.id))) {
			toast("The canvas's file changed outside this tab: its changes are in, and your unsaved ones are kept", { ms: 5000 });
		}
	} else next = reconcileElements(scene(), elements, live.api.getAppState());
	commit(next);
	saved.versions = inFile;
	const asFiled = next.every((element) => inFile.get(element.id) === element.version || (element.isDeleted && !inFile.has(element.id)));
	if (asFiled) saved.sig = signature();
	else if (!checkTimer) checkTimer = setTimeout(check, 300);
};

/** How many scenes the line has brought: a look at the file from before the latest of them is older than it. */
let heard = 0;
/** Whether the hub has said hello on the line as it is now: from then on, it tells this tab what the file gets. */
let greeted = false;
/** Whether the file may have changed without this tab hearing: till the line's first hello, and again once it drops. */
let behind = true;

/** Whether the file holds what this tab last knew it to: nothing in it changed, added or gone since. */
const asKnown = (elements) => {
	const there = new Set();
	for (const element of elements) {
		if (saved.versions.get(element.id) !== element.version) return false;
		there.add(element.id);
	}
	// What this tab still has as the file had it is there too.
	return scene().every((element) => element.isDeleted || saved.versions.get(element.id) !== element.version || there.has(element.id));
};

/**
 * The file as the hub has it now, taken in as a change from outside is, when it isn't what this tab last knew. The
 * hub tells only the pages on its line, so what another tab saved, or an edit outside, while this one was off it (or
 * still opening) would go missing here, and this tab's next save would write over it.
 */
const catchUp = async () => {
	const before = heard;
	const answer = await ask(`/api/canvas/${board}`);
	if (!Array.isArray(answer.scene?.elements)) return;
	for (const [letter, number] of Object.entries(answer.counters ?? {})) {
		if (Number.isInteger(number)) live.counters[letter] = Math.max(live.counters[letter] ?? 0, number);
	}
	// A scene the line brought meanwhile is newer than this answer, and in already.
	if (heard === before && !asKnown(answer.scene.elements)) takeScene({ elements: answer.scene.elements, files: answer.scene.files, external: true, held: answer.held });
	if (live.connected && greeted) behind = false;
};

/**
 * Writes the canvas to its file, if it changed: one save at a time, with the pictures in use that the file doesn't
 * hold. Nothing is saved before the file's scene is in, and while this tab may be behind the file, it looks at the
 * file first.
 */
const save = () => {
	saving = saving.then(async () => {
		await whenLoaded();
		if (behind) await catchUp();
		const api = live.api;
		const sig = signature();
		if (sig === saved.sig) return;
		const appState = api.getAppState();
		const allFiles = api.getFiles();
		const elements = scene();
		const used = usedFiles(elements);
		const files = Object.fromEntries(Object.entries(allFiles).filter(([id]) => used.has(id) && !saved.files.has(id)));
		// The versions as they go: a drag goes on during the save, changing the elements in place.
		const versions = versionsOf(elements);
		const claude = [...live.claudeTouched];
		const answer = await post(
			`/api/canvas/${board}`,
			{
				client: CLIENT,
				elements,
				files,
				appState: { viewBackgroundColor: appState.viewBackgroundColor, gridSize: appState.gridSize ?? 20 },
				counters: live.counters,
				view: viewOf(appState),
				claude,
			},
			"PUT"
		);
		if (answer.offline || !answer.ok) {
			backup();
			// Offline, it tries again until the hub's back; a hub that refused it says why, and the next change tries again.
			const words = answer.offline
				? OFFLINE
				: answer.status === 413
					? "Couldn't save the canvas: it's too big with its pictures. Remove some to save it."
					: `Couldn't save the canvas: ${String(answer.error ?? `the hub answered ${answer.status}`).replace(/\.$/, "")}. Your changes stay in this tab.`;
			if (failure !== words) {
				failure = words;
				toast(words, { ms: 6000 });
			}
			if (answer.offline) retrySoon();
			return;
		}
		if (failure) toast("Canvas saved");
		failure = null;
		clearTimeout(retryTimer);
		for (const id of claude) live.claudeTouched.delete(id);
		saved.versions = versions;
		// The pictures the file holds now, as the hub says: it drops one no live element uses.
		if (Array.isArray(answer.held)) saved.files = new Set(answer.held);
		else for (const id of Object.keys(files)) saved.files.add(id);
		// A picture in use here that the file lacks and that didn't just go (this tab took it for saved, and it was
		// dropped since): the save isn't done until it's there, so it goes now, in a save of its own. One the hub
		// didn't keep though it went isn't sent round again.
		const lacking = [...used].some((id) => allFiles[id] && !saved.files.has(id) && !Object.hasOwn(files, id));
		saved.sig = lacking ? null : sig;
		if (!unsaved()) dropBackup();
		live.pending = answer.pending ?? null;
		notify();
		if (lacking) save();
	});
	// A save that broke mustn't stop the ones after it: the next change tries again.
	saving = saving.catch((error) => console.warn("ContextPen: the canvas didn't save:", error));
	return saving;
};

/** While the hub can't be reached, the save is tried again every two seconds. */
const retrySoon = () => {
	clearTimeout(retryTimer);
	retryTimer = setTimeout(() => {
		if (unsaved()) save();
	}, 2000);
};

// Leaving with changes the file doesn't have, or with ones offered back and not answered: the browser asks first,
// and the session keeps them for a reload.
addEventListener("beforeunload", (event) => {
	const changed = unsaved();
	if (!changed && !unanswered) return;
	if (changed) {
		backup();
		save();
	}
	event.preventDefault();
	event.returnValue = "";
});
addEventListener("pagehide", () => {
	if (unsaved()) backup();
});

let viewTimer = null;
const saveView = (view) => {
	clearTimeout(viewTimer);
	viewTimer = setTimeout(() => {
		saved.view = JSON.stringify(view);
		post(`/api/canvas/${board}/view`, view);
	}, 400);
};

let checkTimer = null;
/** After a change: ids for new things, then a save, once the person isn't mid-gesture. */
const check = () => {
	checkTimer = null;
	const api = live.api;
	if (!api) return;
	const appState = api.getAppState();
	if (isBusy(appState) || appState.isLoading) {
		checkTimer = setTimeout(check, 250);
		return;
	}
	if (ensureRefs()) return; // The change comes round again with its ids.
	if (signature() !== saved.sig) save();
	const view = viewOf(appState);
	if (JSON.stringify(view) !== saved.view) saveView(view);
};
const onChange = (_elements, appState) => {
	document.documentElement.dataset.theme = appState.theme;
	if (!checkTimer) checkTimer = setTimeout(check, 300);
};

/** Saves now, ids first; while the person is still mid-gesture it only saves, leaving every element as it is. */
const flush = async () => {
	clearTimeout(checkTimer);
	checkTimer = null;
	if (!isBusy(live.api.getAppState())) ensureRefs();
	await save();
};

// --- Finding things -------------------------------------------------------------------------------------------------

/** A text's words as written: Excalidraw wraps its `text` to fit its shape, or its width, mid-word at times. */
const writtenOf = (text) => text.originalText ?? text.text ?? "";

/** A thing on the canvas by what Claude calls it: its id (r3), its element id, or its words ("Billing"). */
const find = (name) => {
	if (name === undefined || name === null) return null;
	const wanted = String(name).trim().replace(/^#/, "");
	if (!wanted) return null;
	const elements = alive();
	const own = elements.find((element) => refOf(element) === wanted || element.id === wanted);
	if (own) return own.type === "text" && own.containerId ? (elements.find((one) => one.id === own.containerId) ?? own) : own;
	const lower = wanted.toLowerCase();
	const index = indexScene({ elements });
	for (const element of elements) {
		if (!needsRef(element)) continue;
		const words = element.type === "text" ? writtenOf(element) : element.type === "frame" ? element.name : index.labels.get(element.id);
		if (words && words.replace(/\s+/g, " ").trim().toLowerCase() === lower) return element;
	}
	return null;
};

const findAll = (names) => {
	const found = [];
	const missing = [];
	for (const name of [].concat(names ?? [])) {
		const element = find(name);
		if (element) found.push(element);
		else missing.push(String(name));
	}
	return { found, missing };
};

const nameOf = (element) => refOf(element) ?? element.id.slice(0, 8);
/** A thing's words: a text's, a frame's name, or the words in a shape or on an arrow. */
const labelOf = (element) => {
	if (element.type === "text") return writtenOf(element);
	if (element.type === "frame") return element.name;
	const bound = alive().find((one) => one.type === "text" && one.containerId === element.id);
	return bound ? writtenOf(bound) : "";
};
/** A thing as Claude reads it back: its id and its words, or the words it had (`words`) before a change. */
const said = (element, words = labelOf(element)) => `${nameOf(element)}${words ? ` "${words.replace(/\s+/g, " ").slice(0, 60)}"` : ""}`;

// --- Placing things --------------------------------------------------------------------------------------------------

const MARGIN = 28;
const overlaps = (a, b, margin = MARGIN) =>
	a.x < b.x + b.width + margin && a.x + a.width + margin > b.x && a.y < b.y + b.height + margin && a.y + a.height + margin > b.y;

/** The boxes of what's on the canvas, except some, for finding room. */
const taken = (except = new Set()) =>
	alive()
		.filter((element) => needsRef(element) && !except.has(element.id) && element.type !== "frame")
		.map(boxOf);

/** The first place for a box from `start`, stepping by `step`, that covers nothing. */
const roomFrom = (size, start, step, boxes) => {
	let at = { ...start };
	for (let tries = 0; tries < 120; tries += 1) {
		const box = { x: at.x, y: at.y, width: size.width, height: size.height };
		if (!boxes.some((other) => overlaps(box, other))) return at;
		at = { x: at.x + step.x, y: at.y + step.y };
	}
	return start;
};

/** Where the person is looking, in the canvas's coordinates. */
const viewBox = () => {
	const [x1, y1, x2, y2] = getVisibleSceneBounds(live.api.getAppState());
	return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
};

/** Somewhere for a new box nobody placed: in view if there's room, else right of everything. */
const roomInView = (size, boxes) => {
	const view = viewBox();
	const start = { x: Math.round(view.x + view.width / 2 - size.width / 2), y: Math.round(view.y + view.height / 3 - size.height / 2) };
	const near = roomFrom(size, start, { x: 0, y: size.height + MARGIN }, boxes);
	if (near !== start || !boxes.some((other) => overlaps({ ...start, ...size }, other))) {
		const placed = { ...near, ...size };
		if (placed.y + placed.height < view.y + view.height) return near;
	}
	const all = boxes.length ? unionBox(boxes) : view;
	return roomFrom(size, { x: all.x + all.width + 120, y: Math.max(all.y, view.y + 40) }, { x: 0, y: size.height + MARGIN }, boxes);
};

const SIDES = {
	right: (t, size, gap) => ({ start: { x: t.x + t.width + gap, y: t.y + t.height / 2 - size.height / 2 }, step: { x: 0, y: size.height + MARGIN } }),
	left: (t, size, gap) => ({ start: { x: t.x - gap - size.width, y: t.y + t.height / 2 - size.height / 2 }, step: { x: 0, y: size.height + MARGIN } }),
	below: (t, size, gap) => ({ start: { x: t.x + t.width / 2 - size.width / 2, y: t.y + t.height + gap }, step: { x: size.width + MARGIN, y: 0 } }),
	above: (t, size, gap) => ({ start: { x: t.x + t.width / 2 - size.width / 2, y: t.y - gap - size.height }, step: { x: size.width + MARGIN, y: 0 } }),
};
const sideOf = (word) => ({ right: "right", left: "left", below: "below", under: "below", down: "below", above: "above", up: "above", over: "above" })[String(word ?? "right").toLowerCase()] ?? "right";

/** A place beside a thing: right of it by default, sliding along that side past what's there. */
const roomBeside = (target, size, side, gap, boxes) => {
	const { start, step } = SIDES[sideOf(side)](boxOf(target), size, gap);
	return roomFrom(size, { x: Math.round(start.x), y: Math.round(start.y) }, step, boxes);
};

const overlapArea = (a, b) =>
	Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/**
 * Where Claude's words go by its ink: right of it, above, below or left, whichever covers least of what's on the
 * canvas, the nearer sides first.
 */
const labelSpot = (inked, size, boxes) => {
	const gap = 14;
	const spots = [
		{ x: inked.x + inked.width + gap, y: inked.y + inked.height / 2 - size.height / 2 },
		{ x: inked.x + inked.width / 2 - size.width / 2, y: inked.y - size.height - gap },
		{ x: inked.x + inked.width / 2 - size.width / 2, y: inked.y + inked.height + gap },
		{ x: inked.x - size.width - gap, y: inked.y + inked.height / 2 - size.height / 2 },
		{ x: inked.x + inked.width + gap, y: inked.y - size.height - gap / 2 },
		{ x: inked.x + inked.width + gap, y: inked.y + inked.height + gap / 2 },
		{ x: inked.x - size.width - gap, y: inked.y - size.height - gap / 2 },
		{ x: inked.x - size.width - gap, y: inked.y + inked.height + gap / 2 },
	];
	let best = spots[0];
	let bestScore = Infinity;
	for (const [index, spot] of spots.entries()) {
		const box = { ...spot, width: size.width, height: size.height };
		const covered = boxes.reduce((sum, other) => sum + overlapArea(box, { x: other.x - 8, y: other.y - 8, width: other.width + 16, height: other.height + 16 }), 0);
		const score = covered * 4 + index * 60;
		if (score < bestScore) {
			bestScore = score;
			best = spot;
		}
	}
	return { x: Math.round(best.x), y: Math.round(best.y) };
};

/** Where a box meets the line from its centre toward a point, a gap beyond its edge: where an arrow starts. */
const edgePoint = (box, toward, gap = 6) => {
	const center = centerOf(box);
	const dx = toward.x - center.x;
	const dy = toward.y - center.y;
	// Toward its own middle (two things in one place) there's no way out: it leaves by its right edge.
	if (!dx && !dy) return { x: box.x + box.width + gap, y: center.y };
	const length = Math.hypot(dx, dy) || 1;
	const sx = dx === 0 ? Infinity : box.width / 2 / Math.abs(dx);
	const sy = dy === 0 ? Infinity : box.height / 2 / Math.abs(dy);
	const scale = Math.min(sx, sy);
	return { x: center.x + dx * scale + (dx / length) * gap, y: center.y + dy * scale + (dy / length) * gap };
};

// --- Making things ---------------------------------------------------------------------------------------------------

const PALETTE = {
	red: ["#e03131", "#ffc9c9"],
	green: ["#2f9e44", "#b2f2bb"],
	blue: ["#1971c2", "#a5d8ff"],
	yellow: ["#f08c00", "#ffec99"],
	orange: ["#e8590c", "#ffd8a8"],
	violet: ["#6741d9", "#d0bfff"],
	purple: ["#6741d9", "#d0bfff"],
	pink: ["#c2255c", "#fcc2d7"],
	teal: ["#0c8599", "#99e9f2"],
	gray: ["#495057", "#e9ecef"],
	grey: ["#495057", "#e9ecef"],
	black: ["#1e1e1e", "transparent"],
};
const colorsOf = (word) => PALETTE[String(word ?? "").toLowerCase()] ?? null;

const SHAPES = {
	rectangle: "rectangle",
	rect: "rectangle",
	box: "rectangle",
	square: "rectangle",
	ellipse: "ellipse",
	circle: "ellipse",
	oval: "ellipse",
	diamond: "diamond",
	decision: "diamond",
	text: "text",
	note: "note",
	sticky: "note",
	frame: "frame",
};

const validId = (id) => typeof id === "string" && /^[A-Za-z][\w-]{0,31}$/.test(id);
/**
 * An element id: Claude's name for a new thing when no element ever had it and it isn't another thing's ref,
 * else a random one. `used` holds the scene's ids, deleted ones too (another tab still has those, and would keep
 * the deleted copy over the new one), and the ids given out so far. Words don't count: a box saying "Redis"
 * leaves "redis" free.
 */
const idFor = (wanted, used = new Set(scene().map((element) => element.id))) => {
	const free = validId(wanted) && !used.has(wanted) && !alive().some((element) => refOf(element) === wanted);
	const id = free ? wanted : `ink${Math.random().toString(36).slice(2, 12)}`;
	used.add(id);
	return id;
};

/** A shape, a note or a text, built at the origin and sized to its words; placed later. */
const build = (item, used) => {
	const kind = SHAPES[String(item.shape ?? "rectangle").toLowerCase()] ?? "rectangle";
	const [stroke, fill] = colorsOf(item.color) ?? [null, null];
	const style = ["dashed", "dotted"].includes(item.style) ? item.style : "solid";
	const text = typeof item.text === "string" ? item.text.slice(0, 2000) : "";
	const id = idFor(item.id, used);
	if (kind === "text") {
		const [element] = convertToExcalidrawElements(
			[{ type: "text", id, x: 0, y: 0, text: text || "Text", fontSize: Number(item.size) > 8 && Number(item.size) < 120 ? Number(item.size) : 20, strokeColor: stroke ?? "#1e1e1e" }],
			{ regenerateIds: false }
		);
		return { kind, parts: [element], root: element };
	}
	if (kind === "frame") {
		const [element] = convertToExcalidrawElements([{ type: "frame", id, x: 0, y: 0, width: 400, height: 300, name: text || "Frame", children: [] }], {
			regenerateIds: false,
		});
		return { kind, parts: [element], root: element };
	}
	const type = kind === "note" ? "rectangle" : kind;
	const look = {
		strokeColor: kind === "note" ? "#f08c00" : (stroke ?? "#1e1e1e"),
		backgroundColor: kind === "note" ? "#ffec99" : (fill ?? "transparent"),
		fillStyle: "solid",
		strokeStyle: style,
		roundness: type === "rectangle" ? { type: 3 } : null,
	};
	const label = text
		? { text, fontSize: 18, ...(kind === "note" ? { textAlign: "left", verticalAlign: "top", strokeColor: "#1e1e1e" } : stroke ? { strokeColor: stroke } : {}) }
		: undefined;
	// Measured first, at the size its words want; then made at that size or a comfortable one, whichever is bigger.
	const measured = convertToExcalidrawElements([{ type, x: 0, y: 0, ...look, label }], { regenerateIds: true })[0];
	const wanted = Array.isArray(item.size) ? { width: Number(item.size[0]) || 0, height: Number(item.size[1]) || 0 } : null;
	const minimum = kind === "note" ? { width: 200, height: 120 } : type === "rectangle" ? { width: 160, height: 70 } : { width: 170, height: 100 };
	const width = Math.max(wanted?.width || minimum.width, measured.width);
	const height = Math.max(wanted?.height || minimum.height, measured.height);
	const parts = convertToExcalidrawElements([{ type, id, x: 0, y: 0, width, height, ...look, label }], { regenerateIds: false });
	return { kind, parts, root: parts[0] };
};

const moveParts = (parts, dx, dy) => parts.map((part) => ({ ...part, x: part.x + dx, y: part.y + dy }));

/**
 * An arrow (or a line) between two things, bound to both, so it follows them when the person moves them. It
 * runs centre to centre, starting and ending just outside each.
 */
const connect = (from, to, item, used) => {
	const a = boxOf(from);
	const b = boxOf(to);
	const start = edgePoint(a, centerOf(b));
	const end = edgePoint(b, centerOf(a));
	const isLine = item.line === true || item.kind === "line";
	const [stroke] = colorsOf(item.color) ?? ["#1e1e1e"];
	const parts = convertToExcalidrawElements(
		[
			{
				type: isLine ? "line" : "arrow",
				id: idFor(item.id, used),
				x: start.x,
				y: start.y,
				points: [
					[0, 0],
					[end.x - start.x, end.y - start.y],
				],
				strokeColor: stroke,
				strokeStyle: ["dashed", "dotted"].includes(item.style) ? item.style : "solid",
				startArrowhead: !isLine && item.both ? "arrow" : null,
				endArrowhead: isLine ? null : "arrow",
				label: item.text ? { text: String(item.text).slice(0, 300), fontSize: 16 } : undefined,
			},
		],
		{ regenerateIds: false }
	);
	const arrow = parts[0];
	if (!isLine) {
		arrow.startBinding = { elementId: from.id, focus: 0, gap: 6 };
		arrow.endBinding = { elementId: to.id, focus: 0, gap: 6 };
	}
	return { arrow, parts };
};

/**
 * An arrow re-aimed at the things it joins, after some of them moved (`movedIds`). An end bound to a thing that
 * moved is re-aimed, and on a straight arrow so is its other bound end, as each end of one aims at the other
 * (Excalidraw's own arrows do the same). A bent arrow keeps its middle points, and its end at a thing that stayed
 * keeps its place. An elbow arrow is left as it is: Excalidraw routes those itself when the person next moves
 * what it joins.
 */
const rerouted = (arrow, byId, movedIds) => {
	if (arrow.elbowed || !Array.isArray(arrow.points) || arrow.points.length < 2) return null;
	const from = arrow.startBinding ? byId.get(arrow.startBinding.elementId) : null;
	const to = arrow.endBinding ? byId.get(arrow.endBinding.elementId) : null;
	const straight = arrow.points.length === 2;
	const fromMoved = Boolean(from && movedIds.has(from.id));
	const toMoved = Boolean(to && movedIds.has(to.id));
	const aimStart = Boolean(from) && (fromMoved || (straight && toMoved));
	const aimEnd = Boolean(to) && (toMoved || (straight && fromMoved));
	if (!aimStart && !aimEnd) return null;
	const points = arrow.points.map(([x, y]) => ({ x: arrow.x + x, y: arrow.y + y }));
	const fromBox = from ? boxOf(from) : null;
	const toBox = to ? boxOf(to) : null;
	const gapOf = (binding) => (Number.isFinite(binding?.gap) ? binding.gap : 6);
	// Each end aims along the arrow: a bent one's at the point next to it, a straight one's at what's at its other end.
	const start = aimStart ? edgePoint(fromBox, straight ? (toBox ? centerOf(toBox) : points[1]) : points[1], gapOf(arrow.startBinding)) : points[0];
	const end = aimEnd ? edgePoint(toBox, straight ? (fromBox ? centerOf(fromBox) : points[0]) : points.at(-2), gapOf(arrow.endBinding)) : points.at(-1);
	const path = [start, ...points.slice(1, -1), end];
	const xs = path.map((point) => point.x);
	const ys = path.map((point) => point.y);
	return newElementWith(arrow, {
		x: start.x,
		y: start.y,
		points: path.map((point) => [point.x - start.x, point.y - start.y]),
		width: Math.max(...xs) - Math.min(...xs),
		height: Math.max(...ys) - Math.min(...ys),
		// A re-aimed end points through the middle of its thing, which is Excalidraw's focus 0: its own updates agree.
		...(aimStart ? { startBinding: { ...arrow.startBinding, focus: 0 } } : {}),
		...(aimEnd ? { endBinding: { ...arrow.endBinding, focus: 0 } } : {}),
	});
};

/** Where an arrow's label sits, as Excalidraw puts it: on its middle point, or halfway along its middle segment. */
const middleOf = (points) => {
	if (points.length % 2 === 1) return points[(points.length - 1) / 2];
	const a = points[points.length / 2 - 1];
	const b = points[points.length / 2];
	return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
};

/** Bound text placed where its container wants it: the middle of a shape or of an arrow. */
const recentred = (text, container) => {
	if (container.type === "arrow" || container.type === "line") {
		const middle = middleOf(container.points.map(([x, y]) => ({ x: container.x + x, y: container.y + y })));
		return newElementWith(text, { x: middle.x - text.width / 2, y: middle.y - text.height / 2 });
	}
	return newElementWith(text, { x: container.x + (container.width - text.width) / 2, y: container.y + (container.height - text.height) / 2 });
};

/**
 * After things moved or grew (`movedIds`, with whatever moved along with them): the arrows bound to them follow,
 * and their labels with them. An arrow that moved along with them (one in a frame that moved) keeps its path,
 * and only an end of it bound to something that stayed is re-aimed.
 */
const followArrows = (elements, movedIds) => {
	const byId = new Map(elements.filter((element) => !element.isDeleted).map((element) => [element.id, element]));
	const redrawn = new Map();
	for (const arrow of byId.values()) {
		if (arrow.type !== "arrow") continue;
		const ends = [arrow.startBinding?.elementId, arrow.endBinding?.elementId].filter(Boolean);
		// What moved relative to the arrow: what it joins that moved, or, for an arrow that went along, what stayed.
		const shifted = new Set(ends.filter((id) => movedIds.has(id) !== movedIds.has(arrow.id)));
		if (shifted.size === 0) continue;
		const moved = rerouted(arrow, byId, shifted);
		if (moved) redrawn.set(arrow.id, moved);
	}
	if (redrawn.size === 0) return elements;
	return elements.map((element) => {
		if (redrawn.has(element.id)) return redrawn.get(element.id);
		if (element.type === "text" && !element.isDeleted && redrawn.has(element.containerId)) return recentred(element, redrawn.get(element.containerId));
		return element;
	});
};

/** Whether a box is wholly inside another (a frame's). */
const within = (box, frame) => box.x >= frame.x && box.y >= frame.y && box.x + box.width <= frame.x + frame.width && box.y + box.height <= frame.y + frame.height;

/** A frame grown, if it must be, to hold a box with room round it: the frame itself when it already does. */
const grownToHold = (frame, box) => {
	const x = Math.min(frame.x, Math.round(box.x - 30));
	const y = Math.min(frame.y, Math.round(box.y - 40));
	const right = Math.max(frame.x + frame.width, Math.round(box.x + box.width + 30));
	const bottom = Math.max(frame.y + frame.height, Math.round(box.y + box.height + 30));
	if (x === frame.x && y === frame.y && right === frame.x + frame.width && bottom === frame.y + frame.height) return frame;
	return newElementWith(frame, { x, y, width: right - x, height: bottom - y });
};

/**
 * Places for things put in a frame, in the order given: in rows inside it from its top left, the next row when
 * one would cross its right edge, round what's there already (`boxes`). A thing wider than the frame has a row
 * of its own; the frame is grown to hold them afterwards (grownToHold).
 */
const rowsIn = (frame, sizes, boxes) => {
	const left = frame.x + 30;
	const right = frame.x + frame.width - 30;
	const around = [...boxes];
	return sizes.map((size) => {
		let y = frame.y + 40;
		for (let row = 0; row < 200; row += 1) {
			let x = left;
			let below = Infinity;
			for (let tries = 0; tries < 200; tries += 1) {
				const box = { x, y, width: size.width, height: size.height };
				const blocker = around.find((other) => overlaps(box, other));
				if (!blocker) {
					around.push(box);
					return { x: Math.round(x), y: Math.round(y) };
				}
				below = Math.min(below, blocker.y + blocker.height + MARGIN);
				x = blocker.x + blocker.width + MARGIN;
				if (x + size.width > right) break;
			}
			y = Math.max(y + 1, below);
		}
		around.push({ x: left, y, width: size.width, height: size.height });
		return { x: Math.round(left), y: Math.round(y) };
	});
};

// --- A Mermaid draft ------------------------------------------------------------------------------------------------

/**
 * Excalidraw's handwriting, loaded for some words before they're measured: a page just opened may not have it
 * yet, and words measured in another font come out the wrong size for their shapes. A second and a half at most.
 */
const handwriting = async (words) => {
	try {
		await Promise.race([document.fonts.load("20px Excalifont", words || " "), sleep(1500)]);
	} catch {
		// Measured in the font the page has.
	}
};

/** Where Excalidraw may break a line: at a space, after a hyphen, and on either side of a CJK character. */
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const BREAKS = new RegExp(`\\s+|(?<=-)|(?<=[${CJK}])|(?=[${CJK}])`, "u");

/** How wide Excalidraw writes a label's widest word (what it won't break), in the label's font and size. */
const widestWord = (label) =>
	Math.max(
		0,
		...String(label.text)
			.split(BREAKS)
			.filter(Boolean)
			.map(
				(word) =>
					convertToExcalidrawElements(
						[{ type: "text", x: 0, y: 0, text: word, ...(label.fontSize ? { fontSize: label.fontSize } : {}), ...(label.fontFamily ? { fontFamily: label.fontFamily } : {}) }],
						{ regenerateIds: true }
					)[0].width
			)
	);

/**
 * A drawing (Excalidraw's element skeletons, as Mermaid's are) stretched sideways at a shape that grows by
 * `growth` round its middle. What's left or right of the shape moves over by half the growth, and what's across
 * it spreads in proportion, so the shape's outline stays its outline. A thing moves by where its middle goes and
 * keeps its size, but one holding others (a subgraph) stretches, so they stay in it. An arrow's points stretch,
 * and an end on a thing goes with that thing.
 */
const stretched = (elements, shape, growth) => {
	const half = growth / 2;
	const left = shape.x;
	const right = shape.x + shape.width;
	const middle = left + shape.width / 2;
	const across = (x) => (x <= left ? x - half : x >= right ? x + half : middle + ((x - middle) * (shape.width + growth)) / shape.width);
	const linear = (one) => one.type === "arrow" || one.type === "line";
	const boxed = (one) => !linear(one) && Number.isFinite(one.width) && Number.isFinite(one.height);
	const holds = (one, other) => one.x <= other.x && one.y <= other.y && one.x + one.width >= other.x + other.width && one.y + one.height >= other.y + other.height;
	const holder = (one) => elements.some((other) => other !== one && boxed(other) && holds(one, other));
	/** How far each thing that moves as it is goes, by its id. */
	const shifts = new Map();
	const moved = elements.map((one) => {
		if (one === shape) return { ...one, x: one.x - half, width: one.width + growth };
		if (!boxed(one)) return one.type === "text" ? { ...one, x: across(one.x) } : one;
		if (holder(one)) return { ...one, x: across(one.x), width: across(one.x + one.width) - across(one.x) };
		const shift = across(one.x + one.width / 2) - (one.x + one.width / 2);
		if (one.id !== undefined) shifts.set(one.id, shift);
		return { ...one, x: one.x + shift };
	});
	const endAt = (end, x) => (shifts.has(end?.id) ? x + shifts.get(end.id) : across(x));
	return moved.map((one) => {
		if (!linear(one) || !Array.isArray(one.points) || one.points.length === 0) return one;
		const last = one.points.length - 1;
		const spread = one.points.map(([x, y], index) => {
			const at = one.x + x;
			return { x: index === 0 ? endAt(one.start, at) : index === last ? endAt(one.end, at) : across(at), y: one.y + y };
		});
		return {
			...one,
			x: spread[0].x,
			points: spread.map((point) => [point.x - spread[0].x, point.y - spread[0].y]),
			...(Number.isFinite(one.width) ? { width: spread[last].x - spread[0].x } : {}),
		};
	});
};

/**
 * How wide a shape must be for Excalidraw to write a word this wide in it whole: its words go across all of a
 * box, the middle 70% of an ellipse and the middle half of a diamond, less 5 px each side.
 */
const ROOM = {
	rectangle: (word) => word + 10,
	ellipse: (word) => (word + 10) * Math.SQRT2,
	diamond: (word) => 2 * (word + 10),
};

/**
 * A Mermaid draft with room for its words. Mermaid sizes a shape round its words in a font of its own, and
 * Excalidraw breaks a word too wide for the shape's middle ("Qualifi ed?" in a diamond, "St art" in a circle).
 * Each such shape widens round its middle till its widest word fits, a few px to spare, and the drawing stretches
 * with it (stretched), so nothing it's joined to is pushed into it.
 */
const roomForWords = (skeletons) => {
	let drawn = skeletons;
	for (const [index, one] of skeletons.entries()) {
		if (!ROOM[one.type] || !one.label?.text || !(one.width > 0)) continue;
		const shape = drawn[index];
		const wanted = Math.ceil(ROOM[shape.type](widestWord(shape.label))) + 4;
		if (wanted > shape.width) drawn = stretched(drawn, shape, wanted - shape.width);
	}
	return drawn;
};

// --- Claude's changes ----------------------------------------------------------------------------------------------

/**
 * Claude's changes to the canvas, in order: what goes, what changes, what's added (placed by what it's next to,
 * laid out as a flow when arrows join new things, or in rows inside a frame), a Mermaid draft, frames, and where
 * to look.
 */
const applyOps = async (cmd) => {
	await flush();
	const touched = new Set();
	/** What Claude did, in words: each a line, or a line made at the end, once everything has its id. */
	const did = [];
	const problems = [];
	// Every word the change may write is measured in the canvas's handwriting, loaded first.
	await handwriting(JSON.stringify(cmd));
	// A Mermaid draft is parsed before the scene is read: from reading it to committing nothing waits, so what
	// the person does meanwhile isn't lost under a stale copy.
	let mermaid = null;
	if (typeof cmd.mermaid === "string" && cmd.mermaid.trim()) {
		try {
			const { parseMermaidToExcalidraw } = await import("/vendor/excalidraw/mermaid.js");
			mermaid = await parseMermaidToExcalidraw(cmd.mermaid, { themeVariables: { fontSize: "18px" } });
			mermaid = { ...mermaid, elements: roomForWords(mermaid.elements ?? []) };
		} catch (error) {
			problems.push(`the Mermaid didn't parse: ${String(error?.message ?? error).split("\n")[0]}`);
		}
	}
	await idle();
	let elements = scene();
	const used = new Set(elements.map((element) => element.id));
	const byName = new Map();
	const findHere = (name) => {
		if (byName.has(name)) return elements.find((element) => element.id === byName.get(name) && !element.isDeleted) ?? null;
		const found = find(name);
		return found ? (elements.find((element) => element.id === found.id && !element.isDeleted) ?? null) : null;
	};
	/** The boxes of what's on the canvas as this change leaves it, except some, for finding room. */
	const room = (except = new Set()) =>
		elements.filter((element) => !element.isDeleted && needsRef(element) && element.type !== "frame" && !except.has(element.id)).map(boxOf);
	/** The arrows bound to what moved follow it, with their labels: Claude's change too, not the person's. */
	const follow = (movedIds) => {
		const was = new Map(elements.map((element) => [element.id, element]));
		elements = followArrows(elements, movedIds);
		for (const element of elements) if (was.get(element.id) !== element) touched.add(element.id);
	};
	/** A frame grown, if need be, to hold a box with room round it; arrows bound to the frame follow it. */
	const holdIn = (frameId, box) => {
		const frame = elements.find((element) => element.id === frameId);
		const grown = frame ? grownToHold(frame, box) : null;
		if (!grown || grown === frame) return;
		elements = elements.map((element) => (element.id === frameId ? grown : element));
		touched.add(frameId);
		follow(new Set([frameId]));
	};
	/** Names Claude gave new things that couldn't be their ids: told at the end, with the ids they got instead. */
	const unclaimed = [];
	/**
	 * Claude's name for a new thing (element `id`) as its ref, if it can be an id and no other thing has it as its
	 * id or ref. Words don't count: a box saying "Redis" leaves "redis" free for a new one, which `find` then
	 * answers first.
	 */
	const claim = (wanted, id, kind) => {
		if (wanted === undefined || wanted === null || wanted === "") return null;
		const name = String(wanted);
		if (!validId(wanted)) {
			unclaimed.push({ id, kind, why: `"${name.slice(0, 40)}" can't be an id (a letter, then letters, digits, - or _)` });
			return null;
		}
		const holder = elements.find((element) => !element.isDeleted && element.id !== id && (refOf(element) === name || element.id === name));
		if (holder) {
			unclaimed.push({ id, kind, holder: holder.containerId ?? holder.id, why: `"${name}" is taken` });
			return null;
		}
		return name;
	};

	// What goes: the things, the words in them, and the arrows that hung on them let go.
	for (const name of [].concat(cmd.remove ?? [])) {
		const element = findHere(name);
		if (!element) {
			problems.push(`no ${name} to remove`);
			continue;
		}
		const gone = new Set([element.id]);
		for (const other of elements) if (other.type === "text" && other.containerId === element.id) gone.add(other.id);
		if (element.type === "frame") for (const other of elements) if (other.frameId === element.id) touched.add(other.id);
		elements = elements.map((other) => {
			if (gone.has(other.id)) return newElementWith(other, { isDeleted: true });
			if (other.frameId === element.id) return newElementWith(other, { frameId: null });
			if (other.startBinding?.elementId === element.id || other.endBinding?.elementId === element.id) {
				touched.add(other.id);
				return newElementWith(other, {
					startBinding: other.startBinding?.elementId === element.id ? null : other.startBinding,
					endBinding: other.endBinding?.elementId === element.id ? null : other.endBinding,
				});
			}
			return other;
		});
		for (const id of gone) touched.add(id);
		did.push(`removed ${said(element)}`);
	}

	// What changes.
	for (const change of [].concat(cmd.change ?? [])) {
		const element = findHere(change?.id ?? change?.target);
		if (!element) {
			problems.push(`no ${change?.id ?? change?.target ?? "(no id)"} to change`);
			continue;
		}
		const what = [];
		let current = element;
		// Its words before the change, which Claude knows it by.
		const words = labelOf(element);
		const parts = elements.filter((other) => other.type === "text" && other.containerId === element.id && !other.isDeleted);
		const replace = (next) => {
			elements = elements.map((other) => (other.id === next.id ? next : other));
			current = next;
		};
		let grown = false;
		if (typeof change.text === "string") {
			const text = change.text.slice(0, 2000);
			if (current.type === "text") {
				const [measured] = convertToExcalidrawElements([{ type: "text", x: current.x, y: current.y, text, fontSize: current.fontSize }], { regenerateIds: true });
				replace(newElementWith(current, { text, originalText: text, width: measured.width, height: measured.height }));
			} else if (current.type === "frame") {
				replace(newElementWith(current, { name: text }));
			} else {
				// A shape's words: a new label made for its size, the shape grown if the words want more room.
				const fresh = convertToExcalidrawElements(
					[{ type: current.type === "arrow" || current.type === "line" ? "arrow" : current.type, x: 0, y: 0, label: { text, fontSize: parts[0]?.fontSize ?? 18 } }],
					{ regenerateIds: true }
				);
				const label = fresh.find((one) => one.type === "text");
				if (current.type !== "arrow" && current.type !== "line") {
					const grow = { width: Math.max(current.width, fresh[0].width), height: Math.max(current.height, fresh[0].height) };
					if (grow.width !== current.width || grow.height !== current.height) {
						replace(newElementWith(current, grow));
						grown = true;
					}
				}
				const kept = parts[0];
				const nextLabel = kept
					? newElementWith(kept, { text, originalText: text, width: label.width, height: label.height })
					: { ...label, containerId: current.id, groupIds: current.groupIds, frameId: current.frameId };
				if (kept) elements = elements.map((other) => (other.id === kept.id ? recentred(nextLabel, current) : other));
				else {
					elements = [...elements, recentred(nextLabel, current)];
					replace(newElementWith(current, { boundElements: [...(current.boundElements ?? []), { id: nextLabel.id, type: "text" }] }));
				}
				touched.add(nextLabel.id);
			}
			what.push(`now says "${text.replace(/\s+/g, " ").slice(0, 50)}"`);
		}
		const colors = colorsOf(change.color);
		if (colors) {
			const [stroke, fill] = colors;
			replace(
				newElementWith(
					current,
					current.type === "text" || current.type === "arrow" || current.type === "line" ? { strokeColor: stroke } : { strokeColor: stroke, backgroundColor: fill, fillStyle: "solid" }
				)
			);
			what.push(`now ${change.color}`);
		}
		if (["dashed", "dotted", "solid"].includes(change.style)) {
			replace(newElementWith(current, { strokeStyle: change.style }));
			what.push(change.style);
		}
		let dx = 0;
		let dy = 0;
		// Whether Claude said where it goes: a frame it's put in then grows round it, wherever that is.
		let placed = Array.isArray(change.move) || Array.isArray(change.at);
		if (Array.isArray(change.move)) {
			dx = Number(change.move[0]) || 0;
			dy = Number(change.move[1]) || 0;
		}
		if (Array.isArray(change.at)) {
			dx = (Number(change.at[0]) || 0) - current.x;
			dy = (Number(change.at[1]) || 0) - current.y;
		}
		if (change.near) {
			const target = findHere(change.near);
			if (!target) problems.push(`no ${change.near} to put ${nameOf(current)} next to`);
			else {
				const own = new Set([current.id, ...elements.filter((other) => other.frameId === current.id).map((other) => other.id)]);
				const spot = roomBeside(target, boxOf(current), change.side, Number(change.gap) || 80, room(own));
				dx = spot.x - current.x;
				dy = spot.y - current.y;
				placed = true;
			}
		}
		const resized = Array.isArray(change.size) && current.type !== "arrow" && current.type !== "line";
		if (resized) {
			replace(newElementWith(current, { width: Math.max(20, Number(change.size[0]) || current.width), height: Math.max(20, Number(change.size[1]) || current.height) }));
			what.push(`resized to ${Math.round(current.width)}×${Math.round(current.height)}`);
		}
		// What goes with it: a frame carries what's in it, a shape its words, and an arrow goes along when both
		// things it joins do.
		const carried = new Set([current.id, ...parts.map((part) => part.id)]);
		if (dx || dy) {
			if (current.type === "frame") for (const other of elements) if (other.frameId === current.id && !other.isDeleted) carried.add(other.id);
			for (const other of elements) {
				if (!other.isDeleted && other.type === "arrow" && carried.has(other.startBinding?.elementId) && carried.has(other.endBinding?.elementId)) carried.add(other.id);
			}
			for (const other of elements) if (!other.isDeleted && carried.has(other.containerId)) carried.add(other.id);
			elements = elements.map((other) => (carried.has(other.id) ? newElementWith(other, { x: other.x + dx, y: other.y + dy }) : other));
			for (const id of carried) touched.add(id);
			current = elements.find((other) => other.id === current.id);
			what.push(`moved ${Math.round(dx)}, ${Math.round(dy)}`);
			// Moved wholly out of its frame, where the frame would hide it, it leaves the frame, as it does when the
			// person drags it out.
			const holder = current.frameId && !change.in ? elements.find((other) => other.id === current.frameId && !other.isDeleted) : null;
			if (holder && !overlaps(boxOf(current), boxOf(holder), 0)) {
				elements = elements.map((other) => (carried.has(other.id) && other.frameId === holder.id ? newElementWith(other, { frameId: null }) : other));
				current = elements.find((other) => other.id === current.id);
				what.push(`out of ${nameOf(holder)}`);
			}
		}
		if (resized || grown || dx || dy) {
			const label = elements.find((other) => other.type === "text" && other.containerId === current.id && !other.isDeleted);
			if (label) elements = elements.map((other) => (other.id === label.id ? recentred(label, current) : other));
			follow(carried);
		}
		if (change.in) {
			const frame = findHere(change.in);
			if (frame?.type !== "frame") problems.push(`${change.in} isn't a frame`);
			else if (current.type === "frame") problems.push(`${nameOf(current)} is a frame itself, and frames don't go in frames`);
			else {
				const ids = new Set([current.id, ...elements.filter((other) => other.containerId === current.id && !other.isDeleted).map((other) => other.id)]);
				if (current.type !== "arrow" && current.type !== "line" && !within(boxOf(current), boxOf(frame))) {
					const box = boxOf(current);
					const around = boxOf(frame);
					if (!placed && !overlaps(box, around, 0)) {
						// Wholly outside its frame it would be hidden: it goes in the frame's first free place.
						const [spot] = rowsIn(around, [box], room(ids).filter((other) => overlaps(other, around, 0)));
						const shift = { x: spot.x - box.x, y: spot.y - box.y };
						elements = elements.map((other) => (ids.has(other.id) ? newElementWith(other, { x: other.x + shift.x, y: other.y + shift.y }) : other));
						follow(ids);
						current = elements.find((other) => other.id === current.id);
						what.push(`moved ${Math.round(shift.x)}, ${Math.round(shift.y)}`);
					}
					// Where Claude put it, or partly in already: the frame grows round it.
					holdIn(frame.id, boxOf(current));
				}
				elements = elements.map((other) => (ids.has(other.id) ? newElementWith(other, { frameId: frame.id }) : other));
				current = elements.find((other) => other.id === current.id);
				for (const id of ids) touched.add(id);
				what.push(`into ${nameOf(frame)}`);
			}
		}
		touched.add(current.id);
		for (const part of parts) touched.add(part.id);
		const changed = current;
		did.push((now) => `changed ${said(now.get(changed.id) ?? changed, words)}${what.length ? `: ${what.join(", ")}` : ""}`);
	}

	// What's added: things first, then the arrows between them, then frames round them.
	const adds = [].concat(cmd.add ?? []).filter((item) => item && typeof item === "object");
	const things = adds.filter((item) => !(item.from || item.to || item.arrow || item.line === true) && SHAPES[String(item.shape ?? "rectangle").toLowerCase()] !== "frame");
	const links = adds.filter((item) => item.from || item.to || item.arrow || item.line === true);
	const frames = adds.filter((item) => SHAPES[String(item.shape ?? "").toLowerCase()] === "frame");
	const built = things.map((item) => ({ item, ...build(item, used) }));
	// A thing `in` a frame: a frame this change adds is made round it; in one that's there, it goes in rows inside.
	for (const one of built) {
		if (one.item.in === undefined || one.item.in === null || one.item.in === "") continue;
		const name = String(one.item.in);
		one.into = frames.find((item) => item.id === name || (item.text && item.text === name)) ?? null;
		if (one.into) continue;
		const frame = findHere(name);
		if (frame?.type === "frame") one.frameId = frame.id;
		else problems.push(`${name} isn't a frame`);
	}
	const boxes = room();
	const placedBoxes = () => [...boxes, ...built.filter((one) => one.placed).map((one) => boxOf(one.root))];
	const place = (one, x, y) => {
		one.parts = moveParts(one.parts, Math.round(x) - one.root.x, Math.round(y) - one.root.y);
		one.root = one.parts[0];
		one.placed = true;
	};
	// Places, in passes: coordinates first; then things in a frame that's there, in its rows; then a thing beside
	// another once that one has its place; then a thing an arrow leads to, right of (or below) what leads to it,
	// further off when the arrow has words on it. What's left when nothing else can go goes where the person is
	// looking.
	const flowDown = String(cmd.layout ?? "").toLowerCase() === "down";
	const named = (name) =>
		built.find((one) => one.item.id === name || (one.item.text && one.item.text === name)) ??
		(findHere(name) ? { root: findHere(name), placed: true, existing: true } : null);
	const sizeOf = (one) => ({ width: one.root.width, height: one.root.height });
	for (const one of built) if (Array.isArray(one.item.at)) place(one, Number(one.item.at[0]) || 0, Number(one.item.at[1]) || 0);
	// Before the passes, so a thing can be put beside one of these.
	const rowed = built.filter((one) => one.frameId && !one.placed && !one.item.near);
	for (const frameId of new Set(rowed.map((one) => one.frameId))) {
		const ones = rowed.filter((one) => one.frameId === frameId);
		const around = boxOf(elements.find((element) => element.id === frameId));
		const spots = rowsIn(around, ones.map(sizeOf), placedBoxes().filter((box) => overlaps(box, around, 0)));
		ones.forEach((one, index) => place(one, spots[index].x, spots[index].y));
	}
	for (let pass = 0; pass < built.length * 2 + 2; pass += 1) {
		const waiting = built.filter((one) => !one.placed);
		if (waiting.length === 0) break;
		let progressed = false;
		for (const one of waiting) {
			if (one.item.near) {
				const target = named(one.item.near);
				if (!target) {
					problems.push(`no ${one.item.near} to put "${one.item.text ?? one.item.id}" next to`);
					one.item.near = null;
				} else if (target.placed) {
					const spot = roomBeside(target.root, sizeOf(one), one.item.side, Number(one.item.gap) || 80, placedBoxes());
					place(one, spot.x, spot.y);
					progressed = true;
				}
				continue;
			}
			const feeding = links.filter((link) => link.to === one.item.id || (one.item.text && link.to === one.item.text));
			const fed = feeding.map((link) => ({ link, source: named(link.from) })).find(({ source }) => source?.placed);
			if (!fed) continue;
			const words = String(fed.link.text ?? "");
			const gap = 90 + Math.min(220, words.length * 9);
			const spot = roomBeside(fed.source.root, sizeOf(one), flowDown ? "below" : "right", gap, placedBoxes());
			place(one, spot.x, spot.y);
			progressed = true;
		}
		if (!progressed) {
			const first = waiting.find((one) => !one.item.near) ?? waiting[0];
			const spot = roomInView(sizeOf(first), placedBoxes());
			place(first, spot.x, spot.y);
		}
	}
	// A frame grows to hold what goes in it: in its rows, or where Claude put it, by coordinates or beside a thing.
	for (const one of built) if (one.frameId) holdIn(one.frameId, boxOf(one.root));
	for (const one of built) {
		const ref = claim(one.item.id, one.root.id, one.kind === "rectangle" ? "box" : one.kind);
		one.parts = one.parts.map((part, index) =>
			index === 0 ? { ...part, customData: { ...part.customData, contextpen: { ...(ref ? { ref } : {}), by: "claude" } } } : part
		);
		if (one.frameId) one.parts = one.parts.map((part) => ({ ...part, frameId: one.frameId }));
		one.root = one.parts[0];
		if (one.item.id) byName.set(one.item.id, one.root.id);
		if (one.item.text && !byName.has(one.item.text)) byName.set(one.item.text, one.root.id);
		elements = [...elements, ...one.parts];
		for (const part of one.parts) touched.add(part.id);
		did.push(`added ${one.kind === "rectangle" ? "box" : one.kind}${one.item.text ? ` "${String(one.item.text).replace(/\s+/g, " ").slice(0, 50)}"` : ""}`);
	}
	for (const link of links) {
		const from = findHere(link.from);
		const to = findHere(link.to);
		if (!from || !to) {
			problems.push(`can't join ${link.from ?? "?"} → ${link.to ?? "?"}: ${!from ? `no ${link.from}` : `no ${link.to}`}`);
			continue;
		}
		const { arrow, parts } = connect(from, to, link, used);
		const ref = claim(link.id, arrow.id, arrow.type);
		arrow.customData = { contextpen: { ...(ref ? { ref } : {}), by: "claude" } };
		elements = [
			...elements.map((element) =>
				element.id === from.id || element.id === to.id
					? arrow.type === "arrow"
						? newElementWith(element, { boundElements: [...(element.boundElements ?? []), { id: arrow.id, type: "arrow" }] })
						: element
					: element
			),
			...parts,
		];
		if (link.id) byName.set(link.id, arrow.id);
		for (const part of parts) touched.add(part.id);
		touched.add(from.id);
		touched.add(to.id);
		did.push((now) => `joined ${said(now.get(from.id) ?? from)} → ${said(now.get(to.id) ?? to)}${link.text ? ` "${link.text}"` : ""}`);
	}
	for (const item of frames) {
		// What it holds, as this change leaves things, a thing named here first: one removed in it isn't framed, and
		// a frame doesn't go in another.
		const held = [];
		for (const name of [].concat(item.holds ?? [])) {
			const element = findHere(name);
			if (!element) problems.push(`no ${name} to frame`);
			else if (element.type === "frame") problems.push(`${nameOf(element)} is a frame itself, and frames don't go in frames`);
			else if (!held.some((one) => one.id === element.id)) held.push(element);
		}
		// And what this change put in it by name.
		for (const one of built) {
			if (one.into !== item) continue;
			const fresh = elements.find((element) => element.id === one.root.id && !element.isDeleted);
			if (fresh && !held.some((element) => element.id === fresh.id)) held.push(fresh);
		}
		const { root } = build({ ...item, shape: "frame" }, used);
		let frame = root;
		if (held.length) {
			const around = unionBox(held.map(boxOf));
			frame = { ...frame, x: around.x - 40, y: around.y - 50, width: around.width + 80, height: around.height + 90 };
		} else {
			const size = Array.isArray(item.size) ? { width: Number(item.size[0]) || 400, height: Number(item.size[1]) || 300 } : { width: 400, height: 300 };
			const spot = item.near && findHere(item.near) ? roomBeside(findHere(item.near), size, item.side, 80, room()) : roomInView(size, room());
			frame = { ...frame, ...spot, ...size };
		}
		const ref = claim(item.id, frame.id, "frame");
		frame.customData = { contextpen: { ...(ref ? { ref } : {}), by: "claude" } };
		const inside = new Set(held.map((element) => element.id));
		for (const element of elements) if (inside.has(element.containerId)) inside.add(element.id);
		for (const element of elements) {
			// Arrows wholly between framed things go in the frame too.
			if (element.type === "arrow" && inside.has(element.startBinding?.elementId) && inside.has(element.endBinding?.elementId)) inside.add(element.id);
		}
		for (const element of elements) if (inside.has(element.containerId)) inside.add(element.id);
		elements = [...elements.map((element) => (inside.has(element.id) ? newElementWith(element, { frameId: frame.id }) : element)), frame];
		if (item.id) byName.set(item.id, frame.id);
		for (const id of inside) touched.add(id);
		touched.add(frame.id);
		const name = frame.name;
		did.push((now) => `framed ${held.length ? held.map((element) => said(now.get(element.id) ?? element)).join(", ") : "an empty space"} as "${name}"`);
	}

	// A Mermaid draft: laid out by Mermaid, placed where there's room, each node given an id to name it by.
	if (mermaid) {
		try {
			const drawn = convertToExcalidrawElements(mermaid.elements, { regenerateIds: true });
			const around = unionBox(drawn.filter((element) => !element.isDeleted).map(boxOf));
			const spot = roomInView({ width: around.width, height: around.height }, room());
			const placed = moveParts(drawn, spot.x - around.x, spot.y - around.y).map((part) => ({
				...part,
				customData: withPenData(part, { by: "claude" }),
			}));
			if (mermaid.files) live.api.addFiles(Object.values(mermaid.files));
			elements = [...elements, ...placed];
			for (const part of placed) touched.add(part.id);
			did.push(`drew a diagram from Mermaid (${placed.filter((part) => needsRef(part)).length} things)`);
		} catch (error) {
			problems.push(`the Mermaid didn't draw: ${String(error?.message ?? error).split("\n")[0]}`);
		}
	}

	commit(elements);
	ensureRefs();
	for (const id of touched) live.claudeTouched.add(id);
	// The answer in words once everything has its id, so Claude's new things go by the ids it can use.
	const now = new Map(alive().map((element) => [element.id, element]));
	const lines = did.map((line) => (typeof line === "function" ? line(now) : line));
	for (const { id, kind, holder, why } of unclaimed) {
		const held = holder ? now.get(holder) : null;
		problems.push(`${why}${held ? ` by ${said(held)}` : ""}: the new ${kind} is ${now.has(id) ? nameOf(now.get(id)) : id.slice(0, 8)}`);
	}
	// What Claude made, by the ids it can now use.
	const made = [...touched]
		.map((id) => now.get(id))
		.filter((element) => element && needsRef(element) && penData(element)?.by === "claude")
		.map((element) => said(element));
	let show = [];
	if (cmd.focus || made.length) show = cmd.focus ? findAll(cmd.focus).found : [...touched].map((id) => now.get(id)).filter(Boolean);
	const shown = show.length ? bringIntoView(show) : true;
	await flush();
	if (lines.length) toast(`Claude ${lines.length === 1 ? lines[0] : `made ${lines.length} changes`}`, { claude: true, ...(shown ? {} : showing(show)) });
	else if (!shown) toast(`Claude points you to ${show.slice(0, 4).map(nameOf).join(", ")}`, { claude: true, ...showing(show) });
	return {
		ok: problems.length === 0 || lines.length > 0,
		text: [lines.length ? lines.join("; ") : "Nothing changed.", made.length ? `Ids: ${made.join(", ")}` : null, problems.length ? `Problems: ${problems.join("; ")}` : null]
			.filter(Boolean)
			.join("\n"),
		...(problems.length && !lines.length ? { error: problems.join("; ") } : {}),
		touched: [...touched],
	};
};

/** When the person last pressed the pointer or a key: Claude doesn't move the canvas from under them just then. */
let lastTouch = -Infinity;
for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, () => (lastTouch = performance.now()), { capture: true, passive: true });

const scrollTo = (elements) => {
	const around = unionBox(elements.map(boxOf));
	const view = viewBox();
	live.api.scrollToContent(elements, { fitToViewport: around.width > view.width * 0.8 || around.height > view.height * 0.8, viewportZoomFactor: 0.8, animate: true, duration: 450 });
};

/**
 * Scrolls the person's view to some things, if they're out of it, and lets them see where. Not while they're
 * drawing, dragging or typing, or just after they touched the canvas: then it answers false, and the toast offers
 * to show them.
 */
const bringIntoView = (elements) => {
	const around = unionBox(elements.map(boxOf));
	const view = viewBox();
	const inView = around.x >= view.x && around.y >= view.y && around.x + around.width <= view.x + view.width && around.y + around.height <= view.y + view.height;
	if (inView) return true;
	if (isBusy(live.api.getAppState()) || performance.now() - lastTouch < 1500) return false;
	scrollTo(elements);
	return true;
};

/** A toast's Show, for things Claude didn't scroll to: found again by id when it's pressed, as they may have moved. */
const showing = (elements) => {
	const ids = new Set(elements.map((element) => element.id));
	return {
		ms: 6000,
		actions: [
			{
				label: "Show",
				run: () => {
					const now = alive().filter((element) => ids.has(element.id));
					if (now.length) scrollTo(now);
				},
			},
		],
	};
};

// --- Claude's ink ----------------------------------------------------------------------------------------------------

const VERBS = { circle: "circled", underline: "underlined", box: "boxed", highlight: "highlighted", arrow: "drew an arrow to", check: "ticked", cross: "crossed out", point: "pointed at" };

/** A stroke as a freehand element of the canvas, in Claude's colour: the shape Excalidraw draws its own pen with. */
const strokeElement = (line, { pen, group, data }) => {
	const xs = line.map((point) => point.x);
	const ys = line.map((point) => point.y);
	const x = Math.min(...xs);
	const y = Math.min(...ys);
	const [element] = restoreElements(
		[
			{
				type: "freedraw",
				id: idFor(null),
				x,
				y,
				width: Math.max(...xs) - x,
				height: Math.max(...ys) - y,
				points: line.map((point) => [point.x - x, point.y - y]),
				pressures: [],
				simulatePressure: true,
				strokeColor: INK,
				backgroundColor: "transparent",
				strokeWidth: pen === "highlighter" ? 4 : 1,
				opacity: pen === "highlighter" ? 30 : 100,
				roughness: 0,
				groupIds: [group],
				customData: { contextpen: data },
			},
		],
		null
	);
	return element;
};

/**
 * Claude's pencil on the canvas: it circles, underlines, boxes, highlights, ticks, crosses or points at a thing,
 * the ink drawn stroke by stroke as the pencil moves, with Claude's words beside it. The ink is the canvas's
 * own (freehand strokes and a text, grouped), so the person can move it or delete it like anything else.
 */
const claudeInk = async (cmd) => {
	await flush();
	const kind = VERBS[cmd.kind] ? cmd.kind : "circle";
	const name = cmd.target?.quote ?? cmd.target?.ref ?? cmd.target?.selector ?? cmd.target?.text ?? cmd.target;
	if (cmd.target?.at !== undefined || cmd.target?.from !== undefined || cmd.target?.mark !== undefined) {
		return { ok: false, error: "On a canvas, name a thing: its id (r3) or its words." };
	}
	const target = find(name);
	if (!target) return { ok: false, error: `Nothing called ${JSON.stringify(String(name ?? ""))} on the canvas. Read it with outline for the ids.` };
	const fromName = cmd.from?.quote ?? cmd.from?.ref ?? cmd.from;
	const from = cmd.from ? find(fromName) : null;
	if (cmd.from && !from) return { ok: false, error: `Nothing called ${JSON.stringify(String(fromName))} on the canvas.` };
	const box = boxOf(target);
	const reading = `${VERBS[kind]} ${said(target)}${from ? ` from ${said(from)}` : ""}`;
	const shown = bringIntoView(from ? [target, from] : [target]);
	// Out of view while the person works elsewhere: the ink goes on, and the toast offers to show it.
	const tell = () => {
		if (!shown) toast(`Claude ${reading}`, { claude: true, ...showing(from ? [target, from] : [target]) });
	};
	await sleep(document.hidden ? 0 : 260);
	if (kind === "point") {
		if (!document.hidden) ring(centerOf(box));
		tell();
		return { ok: true, drew: reading, touched: [] };
	}
	const view = viewBox();
	const seed = seedOf(`${kind}:${target.id}:${Date.now()}`);
	const stroke = kind === "arrow" && from ? arrowBetween(boxOf(from), box, seed) : inkStroke(kind, box, view, seed);
	const group = `ink-${Math.random().toString(36).slice(2, 10)}`;
	const lines = stroke.pieces.map((piece) => (piece.curve ? spline(piece.points) : densify(piece.points))).filter((line) => line.length > 1);
	const pieces = lines.map((line, index) =>
		strokeElement(line, {
			pen: stroke.pen,
			group,
			data: index === 0 ? { by: "claude", ink: true, kind, target: nameOf(target), reading, label: cmd.label ?? "" } : { by: "claude", ink: true, part: true },
		})
	);
	const touched = pieces.map((piece) => piece.id);
	live.busy += 1;
	notify();
	try {
		// Each stroke appears as the pencil draws it.
		for (const piece of pieces) {
			const full = piece.points;
			commit([...scene(), { ...piece, points: full.slice(0, 2) }]);
			const length = full.length;
			await frames(Math.min(900, Math.max(180, length * 3)), (t) => {
				const count = Math.max(2, Math.ceil(length * easeInOut(t)));
				const shown = full.slice(0, count);
				patch(new Map([[piece.id, (element) => newElementWith(element, { points: shown })]]));
				const tip = shown.at(-1);
				pencilAt({ x: piece.x + tip[0], y: piece.y + tip[1] });
			});
		}
		if (cmd.label) {
			const [text] = convertToExcalidrawElements(
				[{ type: "text", x: 0, y: 0, text: String(cmd.label).slice(0, 300), fontSize: 18, strokeColor: INK_TEXT }],
				{ regenerateIds: true }
			);
			const inked = unionBox([box, ...pieces.map(boxOf)]);
			const spot = labelSpot(inked, { width: text.width, height: text.height }, [...taken(new Set([target.id])), ...alive().filter((one) => penData(one)?.ink).map(boxOf)]);
			const label = { ...text, x: spot.x, y: spot.y, groupIds: [group], customData: { contextpen: { by: "claude", ink: true, part: true } } };
			pencilAt({ x: label.x - 6, y: label.y + 10 });
			commit([...scene(), label]);
			touched.push(label.id);
		}
	} finally {
		live.busy -= 1;
		notify();
		restPencil();
	}
	for (const id of touched) live.claudeTouched.add(id);
	await flush();
	tell();
	return { ok: true, drew: reading, touched };
};

/** Claude's ink off the canvas: all of it, or that on some things. */
const clearInk = async (cmd) => {
	await flush();
	const on = cmd.on ? new Set(findAll(cmd.on).found.map(nameOf)) : null;
	const groups = new Set(
		alive()
			.filter((element) => penData(element)?.ink && !penData(element).part && (!on || on.has(penData(element).target)))
			.map((element) => element.groupIds?.[0])
			.filter(Boolean)
	);
	const gone = alive().filter((element) => penData(element)?.ink && (!on || groups.has(element.groupIds?.[0])));
	if (gone.length === 0) return { ok: true, text: "No ink of yours to clear.", touched: [] };
	patch(new Map(gone.map((element) => [element.id, (one) => newElementWith(one, { isDeleted: true })])));
	for (const element of gone) live.claudeTouched.add(element.id);
	await flush();
	return { ok: true, text: `Cleared ${groups.size} mark${groups.size === 1 ? "" : "s"} of yours.`, touched: gone.map((element) => element.id) };
};

/** A picture of the canvas, or of some things on it, for when the words don't carry it (a sketch). */
const picture = async (cmd) => {
	await flush();
	const only = cmd.only ? findAll(cmd.only).found : [];
	const elements = only.length ? alive().filter((element) => only.some((one) => one.id === element.id || element.containerId === one.id || element.frameId === one.id)) : alive();
	if (elements.length === 0) return { ok: false, error: "The canvas is empty." };
	const appState = live.api.getAppState();
	const blob = await exportToBlob({
		elements,
		appState: { ...appState, exportBackground: true, exportWithDarkMode: false, viewBackgroundColor: "#ffffff" },
		files: live.api.getFiles(),
		mimeType: "image/png",
		exportPadding: 24,
		getDimensions: (width, height) => {
			const scale = Math.min(2, 1600 / Math.max(width, height));
			return { width: width * scale, height: height * scale, scale };
		},
	});
	const image = await new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.readAsDataURL(blob);
	});
	const answer = await post(`/api/canvas/${board}/picture`, { image });
	return answer.ok ? { ok: true, path: answer.path } : { ok: false, error: answer.error ?? "Couldn't save the picture." };
};

let queue = Promise.resolve();
/** Claude's commands, one at a time, in the order they came. */
const runCommand = (cmd) => {
	const job = queue.then(async () => {
		// Claude's words show at once; what changes the canvas waits for the person's gesture to end.
		if (cmd.type !== "say") await idle();
		switch (cmd.type) {
			case "flush":
				await flush();
				return { ok: true };
			case "draw":
				return claudeInk(cmd);
			case "canvas":
				if (cmd.clear === "claude" || cmd.clearInk) return clearInk(cmd);
				return applyOps(cmd);
			case "clear":
				return clearInk(cmd);
			case "picture":
				return picture(cmd);
			case "say":
				toast(String(cmd.text ?? "").slice(0, 400), { claude: true, ms: Math.max(4000, String(cmd.text ?? "").length * 70) });
				return { ok: true };
			default:
				return { ok: false, error: `A canvas doesn't do ${cmd.type}.` };
		}
	});
	queue = job.catch(() => {});
	return job;
};

// --- The line to the hub -----------------------------------------------------------------------------------------------

const handlers = {
	hello: ({ marks, claude }) => {
		handlers.claude(claude);
		const mark = (marks ?? []).find((one) => one.kind === "canvas");
		live.pending = mark && (mark.status === "pending" || mark.status === "leased") ? mark.reading : null;
		notify();
		// On the line: what the file got while this tab was off it comes in, then what changed here is saved.
		greeted = true;
		save();
	},
	claude: (claude) => {
		// Whether the canvas is in a project at all: one started on the home page while no session, or several, listened
		// isn't, until it's given one there.
		live.claude = { listening: Boolean(claude?.listening), working: Boolean(claude?.working), noProject: claude?.noProject === true };
		notify();
	},
	mark: (mark) => {
		if (mark.kind !== "canvas") return;
		live.pending = mark.status === "pending" || mark.status === "leased" ? mark.reading : null;
		notify();
	},
	removed: ({ ids }) => {
		if (ids.some((id) => id.startsWith("m_cv"))) {
			live.pending = null;
			notify();
		}
	},
	sent: ({ via }) => {
		live.pending = null;
		live.sending = false;
		live.sentCount = (live.sentCount ?? 0) + 1;
		notify();
		toast(via === "send" ? "Sent to Claude" : "Your changes went to Claude with your message");
	},
	/** The canvas's changes were handed to Claude and given back (the turn didn't take them): a Send hears so now. */
	released: ({ ids }) => {
		if (!live.sending || !(ids ?? []).some((id) => id.startsWith("m_cv"))) return;
		live.sending = false;
		notify();
		toast("Claude didn't get it after all: it goes with your next message", { ms: 4000 });
	},
	/** What the file holds now: another tab's save, or a change from outside (see takeScene). */
	scene: (data) => {
		if (data.from === CLIENT) return;
		heard += 1;
		// Before the file's scene is in, it would be replaced by what loads: it's taken up once that's there, in the
		// order the line brought it, so an older file never lands over a newer one.
		if (loading()) {
			whenLoaded()
				.then(() => takeScene(data))
				.catch((error) => console.warn("ContextPen:", error));
			return;
		}
		takeScene(data);
	},
	command: async ({ id, cmd }) => {
		let result;
		try {
			result = await runCommand(cmd);
		} catch (error) {
			result = { ok: false, error: String(error?.message ?? error) };
		}
		post("/api/result", { id, result });
	},
};

let socket = null;
const listen = () => {
	if (socket) return;
	let opened = false;
	socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws?board=${encodeURIComponent(board)}&client=${CLIENT}`);
	// What changed here while the hub was away is saved once it says hello, after a look at what the file got.
	socket.addEventListener("open", () => {
		opened = true;
		live.connected = true;
		live.seenHub = true;
		notify();
	});
	socket.addEventListener("message", (message) => {
		let parsed = null;
		try {
			parsed = JSON.parse(message.data);
		} catch {
			return;
		}
		try {
			handlers[parsed.event]?.(parsed.data);
		} catch (error) {
			console.warn("ContextPen:", error);
		}
	});
	socket.addEventListener("close", () => {
		socket = null;
		live.connected = false;
		// Off the line, the hub can't tell this tab what the file gets: the next save looks first.
		greeted = false;
		behind = true;
		live.claude = { listening: false, working: false };
		notify();
		setTimeout(listen, opened ? 600 : 1500);
	});
};
document.addEventListener("visibilitychange", () => {
	if (!document.hidden && !socket) listen();
	// A hidden tab may be discarded without unloading: what isn't saved is kept for when it's back.
	if (document.hidden && unsaved()) backup();
});

// --- Send -------------------------------------------------------------------------------------------------------------

/** What the person has selected, by the ids Claude knows: a shape for the words in it, each once. */
const selectedNames = () => {
	const appState = live.api?.getAppState();
	if (!appState) return [];
	const byId = new Map(alive().map((element) => [element.id, element]));
	const names = [];
	for (const [id, selected] of Object.entries(appState.selectedElementIds ?? {})) {
		let element = selected ? byId.get(id) : null;
		if (element?.type === "text" && element.containerId) element = byId.get(element.containerId) ?? element;
		if (!element || !needsRef(element)) continue;
		const name = nameOf(element);
		if (!names.includes(name)) names.push(name);
	}
	return names;
};
const listed = (names, most = 6) => `${names.slice(0, most).join(", ")}${names.length > most ? ` and ${names.length - most} more` : ""}`;

/** How many Sends this page has made: each answers for itself only, never for a Send made after it. */
let sends = 0;

/** The canvas goes to Claude now: what changed, what's selected (as it is this moment), and the person's note. */
const sendToClaude = async (note) => {
	sends += 1;
	const send = sends;
	// What's selected as Send is pressed, not once the canvas has saved: a click meanwhile doesn't change what goes.
	const view = viewOf(live.api.getAppState());
	// Sending from the start: Claude can take it before this page hears the hub's answer.
	live.sending = true;
	notify();
	await flush();
	// Claude reads the canvas from its file: one the hub won't save would reach Claude without the latest changes.
	if (unsaved() && failure && failure !== OFFLINE) {
		if (send !== sends) return;
		live.sending = false;
		notify();
		return toast(`Not sent: Claude would get the canvas without your latest changes. ${failure}`, { ms: 6000 });
	}
	const answer = await post(`/api/canvas/${board}/send`, { note, view });
	// Sent again meanwhile: the later Send says how it went, and this one says nothing.
	if (send !== sends) return;
	if (answer.offline || !answer.ok) {
		live.sending = false;
		notify();
		if (answer.offline) return toast("Can't reach the ContextPen hub");
		return toast(
			answer.count === 0
				? "Nothing new for Claude: change something, select something, or write a note"
				: answer.error
					? `Couldn't send: ${answer.error}`
					: live.claude.noProject
						? NO_PROJECT
						: "No Claude session has this project open: it goes with your next message",
			{ ms: 4000 }
		);
	}
	setTimeout(() => {
		// Taken by now, or sent again since: the later Send waits its own 20 seconds.
		if (!live.sending || send !== sends) return;
		live.sending = false;
		notify();
		toast("Claude hasn't taken it yet: it goes with your next message", { ms: 4000 });
	}, 20_000);
};

/** Whether keys pressed in an element are typing: a field, or something editable. */
const typingIn = (target) => target instanceof Element && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * Whether ⌘↵ is Excalidraw's own just now: it finishes the text being written, edits a selected line or arrow,
 * and crops a selected picture.
 */
const excalidrawHasKeys = (appState) => {
	if (appState.editingTextElement || appState.editingLinearElement || appState.openDialog || appState.croppingElementId) return true;
	const ids = Object.keys(appState.selectedElementIds ?? {}).filter((id) => appState.selectedElementIds[id]);
	if (ids.length !== 1) return false;
	const only = alive().find((element) => element.id === ids[0]);
	return Boolean(only && (((only.type === "arrow" || only.type === "line") && !only.elbowed) || only.type === "image"));
};

const SendPop = ({ onClose }) => {
	const [note, setNote] = useState("");
	const field = useRef(null);
	const pop = useRef(null);
	const closing = useRef(onClose);
	closing.current = onClose;
	useEffect(() => {
		// The field takes the focus in the next frame, once Excalidraw is done with the press that opened it.
		const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
		// It closes as a popover does: on Escape wherever the focus is, and on a press outside it, but not on Send,
		// whose own click closes it.
		const escape = (event) => {
			if (event.key !== "Escape" || event.isComposing || live.api?.getAppState().openDialog) return;
			closing.current();
			// Escape closes the popover alone: the person's selection and tool stay as they were. Typed in a field of
			// Excalidraw's own, it's that field's Escape too.
			if (!typingIn(event.target) || pop.current?.contains(event.target)) event.stopPropagation();
		};
		const outside = (event) => {
			if (pop.current?.contains(event.target) || event.target.closest?.(".contextpen-send")) return;
			closing.current();
		};
		addEventListener("keydown", escape, true);
		addEventListener("pointerdown", outside, true);
		return () => {
			cancelAnimationFrame(frame);
			removeEventListener("keydown", escape, true);
			removeEventListener("pointerdown", outside, true);
		};
	}, []);
	const selected = selectedNames();
	// With nothing changed and nothing selected, there's nothing to send but a note. A change made a moment ago
	// counts before the hub has it: Send saves it first.
	const empty = !live.pending && selected.length === 0 && !unsaved();
	const ready = !empty || note.trim().length > 0;
	const go = () => {
		if (!ready) return;
		onClose();
		sendToClaude(note.trim());
	};
	return h(
		"div",
		{ ref: pop, className: "contextpen-pop", role: "dialog", "aria-label": "Send the canvas to Claude", onKeyDown: (event) => event.stopPropagation() },
		live.pending ? h("p", null, `Since Claude last looked you ${live.pending.replace(/^changed the canvas: /, "changed: ")}.`) : null,
		selected.length ? h("p", { className: "selected" }, `Claude gets what you've selected: ${listed(selected)}.`) : null,
		empty ? h("p", null, "Nothing new since Claude last looked. Write what you want, or select something to point at.") : null,
		h("textarea", {
			ref: field,
			value: note,
			"aria-label": "Note for Claude",
			placeholder: empty ? "What should Claude do?" : "What should Claude do? (optional)",
			onChange: (event) => setNote(event.target.value),
			onKeyDown: (event) => {
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
					event.preventDefault();
					go();
				}
			},
		}),
		h(
			"div",
			{ className: "row" },
			h("button", { className: "cancel", onClick: onClose }, "Cancel"),
			h("button", { className: "go", onClick: go, disabled: !ready, title: ready ? "Send to Claude" : "Write a note, or select something, to send" }, `Send ${SEND_KEYS}`)
		)
	);
};

/**
 * The canvas's corner: whether Claude is here (and working), and Send. Below 1100 px its words go and the icons
 * stay; on Excalidraw's phone layout it's a floating Send at the bottom right instead of a place in the tool row.
 */
const ContextPenBar = ({ mobile = false }) => {
	const [, redraw] = useState(0);
	const [open, setOpen] = useState(false);
	useEffect(() => {
		const watcher = () => redraw((count) => count + 1);
		watchers.add(watcher);
		return () => watchers.delete(watcher);
	}, []);
	useEffect(() => {
		// ⌘↵ opens Send. It's heard after Excalidraw's own keys: what they took (a text finished, a Mermaid draft
		// put in) stays theirs, and so does anything typed into a field.
		const keys = (event) => {
			if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.defaultPrevented || event.isComposing) return;
			if (typingIn(event.target) && !event.target.closest(".contextpen-pop")) return;
			const appState = live.api?.getAppState();
			if (!appState || excalidrawHasKeys(appState)) return;
			event.preventDefault();
			if (open) document.querySelector(".contextpen-pop textarea")?.focus();
			else setOpen(true);
		};
		addEventListener("keydown", keys);
		return () => removeEventListener("keydown", keys);
	}, [open]);
	/**
	 * Send's popover closed, by any of its ways. The focus goes back to the canvas, where its keys work, if it fell
	 * to the page with the popover's field, or sits on the floating Send, which is outside the canvas.
	 */
	const close = () => {
		setOpen(false);
		requestAnimationFrame(() => {
			const at = document.activeElement;
			if (!at || at === document.body || at.closest(".contextpen-bar.mobile")) focusCanvas();
		});
	};
	const state = !live.connected ? "" : live.claude.listening ? "live" : "hub";
	const title = !live.connected
		? "Not connected to the ContextPen hub"
		: live.claude.noProject
			? NO_PROJECT
			: !live.claude.listening
				? "No Claude session has this project open: changes wait for one"
				: live.claude.working
					? "Claude is working"
					: "Claude has this project open";
	return h(
		"div",
		{ className: `contextpen-bar${mobile ? " mobile" : ""}` },
		h(
			"span",
			{ className: `contextpen-claude ${state} ${live.busy || live.claude.working ? "busy" : ""}`, title },
			h("span", { className: "dot" }),
			mobile ? null : h(Mark, { state: live.busy || live.claude.working ? "working" : live.connected || live.seenHub ? "" : "loading", sent: live.sentCount ?? 0 }),
			h("span", { className: "label" }, "Claude")
		),
		h(
			"button",
			{
				className: `contextpen-send${live.pending ? "" : " quiet"}`,
				// Narrow, the button is its icon alone: its tooltip says what its words would.
				title: live.sending ? "Sending to Claude…" : live.pending ? `${live.pending} (${SEND_KEYS})` : `Send the canvas to Claude (${SEND_KEYS})`,
				"aria-label": live.sending ? "Sending to Claude" : "Send to Claude",
				"aria-haspopup": "dialog",
				"aria-expanded": open,
				onClick: () => (open ? close() : setOpen(true)),
				disabled: live.sending,
			},
			h("span", { className: "icon", dangerouslySetInnerHTML: { __html: SEND } }),
			h("span", { className: "label" }, live.sending ? "Sending…" : "Send to Claude"),
			live.pending && !live.sending ? h("span", { className: "count" }, "new") : null
		),
		open ? h(SendPop, { onClose: close }) : null
	);
};

/** The bar on Excalidraw's phone layout, which has no room for it in the tool row: shown while Excalidraw says so. */
const MobileBar = () => {
	const [, redraw] = useState(0);
	useEffect(() => {
		const watcher = () => redraw((count) => count + 1);
		watchers.add(watcher);
		return () => watchers.delete(watcher);
	}, []);
	return live.mobile ? h(ContextPenBar, { mobile: true }) : null;
};

/** Excalidraw's top right: the bar on its desktop layout; on its phone layout, MobileBar shows it instead. */
const topRight = (isMobile) => {
	if (live.mobile !== Boolean(isMobile)) {
		live.mobile = Boolean(isMobile);
		document.documentElement.classList.toggle("contextpen-mobile", live.mobile);
		// Excalidraw is rendering: the bars hear of it once that's done.
		queueMicrotask(notify);
	}
	return isMobile ? null : h(ContextPenBar);
};

// Excalidraw works out its phone or desktop layout as the window is resized, but shows it only at its next
// render, so a window narrowed past its breakpoint kept a desktop row too wide for it: it gets that render.
let resizeTimer = null;
addEventListener("resize", () => {
	clearTimeout(resizeTimer);
	resizeTimer = setTimeout(() => live.api?.updateScene({ appState: {}, captureUpdate: CaptureUpdateAction.NEVER }), 150);
});

/** The mark, its state a class: React leaves the element be between changes, so its turning never restarts. */
const Mark = ({ state, sent }) => {
	const ref = useRef(null);
	useEffect(() => {
		if (sent) swingOrbit(ref.current);
	}, [sent]);
	return h(
		"span",
		{ className: "mark" },
		h(
			"svg",
			{ ref, className: `cp-orbit${state ? ` ${state}` : ""}`, viewBox: "0 0 100 100", width: 15, height: 15, "aria-hidden": "true" },
			h("path", { className: "claude", pathLength: 1, d: ORBIT_PATHS.claude }),
			h("path", { className: "you", pathLength: 1, d: ORBIT_PATHS.you }),
			h("circle", { className: "point", cx: 50, cy: 50, r: 7 })
		)
	);
};

// --- The canvas -----------------------------------------------------------------------------------------------------------

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
const initialElements = restoreElements(loaded.scene.elements ?? [], null);

/**
 * Changes this tab had that its file doesn't, from before it reloaded: offered back till the person answers, Restore
 * taking the newer copy of each thing and Discard letting them go.
 */
const offerRestore = () => {
	if (!unanswered) return;
	const here = new Map(scene().map((element) => [element.id, element]));
	const kept = restoreElements(unanswered, null);
	const lost = kept.some((element) => (here.has(element.id) ? element.version > here.get(element.id).version : !element.isDeleted));
	if (!lost) {
		unanswered = null;
		keepUnsaved();
		return;
	}
	toast("This tab had changes that weren't saved when it reloaded", {
		stays: true,
		actions: [
			{
				label: "Restore",
				run: () => {
					unanswered = null;
					// The person's own step: ⌘Z takes it back.
					live.api.updateScene({ elements: reconcileElements(scene(), kept, live.api.getAppState()), captureUpdate: CaptureUpdateAction.IMMEDIATELY });
				},
			},
			{
				label: "Discard",
				run: () => {
					unanswered = null;
					keepUnsaved();
				},
			},
		],
	});
};

const App = () =>
	h(
		Excalidraw,
		{
			excalidrawAPI: (api) => {
				if (live.api) return;
				live.api = api;
				// The file as it loaded is what's saved, not the empty scene before it's in: opening a canvas doesn't write it.
				saved.sig = `${hashElementsVersion(initialElements)}:${Object.keys(loaded.scene.files ?? {}).length}`;
				// Each thing's version as the file has it, those Excalidraw doesn't take too: a look at the file finds it as known.
				saved.versions = versionsOf((loaded.scene.elements ?? []).filter((element) => typeof element?.id === "string"));
				saved.files = new Set(Array.isArray(loaded.held) ? loaded.held : Object.keys(loaded.scene.files ?? {}));
				listen();
				const settle = () => {
					if (loading()) return setTimeout(settle, 100);
					offerRestore();
					check();
				};
				setTimeout(settle, 500);
			},
			initialData: {
				elements: initialElements,
				appState: {
					viewBackgroundColor: loaded.scene.appState?.viewBackgroundColor ?? "#ffffff",
					gridSize: loaded.scene.appState?.gridSize ?? 20,
					theme: dark ? "dark" : "light",
				},
				files: loaded.scene.files ?? {},
				scrollToContent: true,
			},
			name: loaded.board.title,
			onChange,
			renderTopRightUI: topRight,
			UIOptions: { canvasActions: { saveToActiveFile: false, toggleTheme: true } },
			autoFocus: true,
		},
		h(
			MainMenu,
			null,
			h(MainMenu.DefaultItems.LoadScene),
			h(MainMenu.DefaultItems.Export),
			h(MainMenu.DefaultItems.SaveAsImage),
			h(MainMenu.DefaultItems.ClearCanvas),
			h(MainMenu.Separator),
			h(MainMenu.DefaultItems.ToggleTheme),
			h(MainMenu.DefaultItems.ChangeCanvasBackground),
			h(MainMenu.DefaultItems.Help)
		),
		h(
			WelcomeScreen,
			null,
			h(WelcomeScreen.Hints.MenuHint),
			h(WelcomeScreen.Hints.ToolbarHint),
			h(WelcomeScreen.Hints.HelpHint),
			h(
				WelcomeScreen.Center,
				null,
				h(WelcomeScreen.Center.Logo, null, loaded.board.title),
				h(WelcomeScreen.Center.Heading, null, "A canvas you and Claude share. Draw, write and connect things; Claude reads them by id and can add to them. Send to Claude when you want a hand.")
			)
		)
	);

createRoot(document.getElementById("app")).render(h(Fragment, null, h(App), h(MobileBar)));
window.__canvas = { live, find, runCommand, scene, flush, roomForWords };
