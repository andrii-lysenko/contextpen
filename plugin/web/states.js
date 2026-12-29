/**
 * Holding a state the pointer or the keyboard would lose as soon as the person reaches for the pen: an element's
 * hover and focus styles kept on, the page's animations paused, and the events that would close a menu (the pointer
 * leaving, focus going) kept from the page. A script can't set :hover, so each rule about a state is copied with a
 * class in its place, and the class put on the element and what holds it. The copy goes in just after its rule, in
 * the rule's own sheet, layer and nesting, so it weighs in the cascade as the rule does; where a sheet can't take it,
 * in a sheet of the kit's own just after that one.
 */
import { REPLAY } from "./recorder.js";

/** What each state becomes in the copies: :focus-visible and :focus-within first, so :focus doesn't take them. */
const STATES = [
	[/:hover\b/g, ".contextpen-hover"],
	[/:focus-visible\b/g, ".contextpen-focus"],
	[/:focus-within\b/g, ".contextpen-focus-within"],
	[/:focus\b/g, ".contextpen-focus"],
];
const STATEFUL = /:hover\b|:focus\b|:focus-visible\b|:focus-within\b/;
/** The events that close a hover menu or a focused dropdown when the pointer or the focus goes to the pen. */
const LEAVING = ["mouseout", "mouseleave", "pointerout", "pointerleave", "focusout", "blur"];
/**
 * Sheets a CSS-in-JS runtime keeps by the index of each rule (emotion, styled-components and the like): a rule put in
 * among theirs would have them delete the wrong one. Their copies go in a sheet of the kit's own, just after theirs.
 */
const KEPT_BY_INDEX = "style[data-emotion], [data-styled], [data-styled-jsx], [data-s], [data-jss], [data-twind]";

/** Whether a runtime keeps a sheet's rules by index: one named above, or a <style> with rules but no text of its own. */
const keptByIndex = (sheet) => {
	const owner = sheet.ownerNode;
	if (!(owner instanceof Element)) return false;
	if (owner.matches(KEPT_BY_INDEX)) return true;
	// Rules put in by script, the way a runtime in production puts them in, where its own count of them is the index.
	return owner.localName === "style" && !owner.textContent.trim() && sheet.cssRules.length > 0;
};

/**
 * What an element carries while its CSS animations are held, and the rule that holds them. A CSS animation paused by
 * script would keep that play state for good, deaf to the page's own animation-play-state (a hover that pauses it).
 */
const STILL = "data-contextpen-hover-held";
const STILL_RULE = `[${STILL}], [${STILL}]::before, [${STILL}]::after { animation-play-state: paused !important; }`;

const safeMatches = (element, selector) => {
	try {
		return element.matches(selector);
	} catch {
		return false;
	}
};

const indexOf = (list, rule) => Array.prototype.indexOf.call(list, rule);

const isCssAnimation = (animation) => typeof CSSAnimation !== "undefined" && animation instanceof CSSAnimation;

const GROUPS = { CSSMediaRule: "media", CSSSupportsRule: "supports", CSSContainerRule: "container" };

/** A selector list's selectors, split at its own commas (not those inside :is(…) or [attr="a,b"]). */
const selectorsOf = (list) => {
	const parts = [];
	let depth = 0;
	let quote = null;
	let from = 0;
	for (let index = 0; index < list.length; index += 1) {
		const char = list[index];
		if (quote) {
			if (char === quote && list[index - 1] !== "\\") quote = null;
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "(" || char === "[") depth += 1;
		else if (char === ")" || char === "]") depth -= 1;
		else if (char === "," && depth === 0) {
			parts.push(list.slice(from, index).trim());
			from = index + 1;
		}
	}
	parts.push(list.slice(from).trim());
	return parts.filter(Boolean);
};

/** A selector with each state in it as its class. */
const asHeld = (selector) => STATES.reduce((text, [state, name]) => text.replace(state, name), selector);

/** A nested rule's selector in full: `&` is the rule it sits in, and without one it's inside that rule. */
const wholeSelector = (own, parent) => {
	if (!parent) return own;
	return own.includes("&") ? own.replaceAll("&", `:is(${parent})`) : `:is(${parent}) ${own}`;
};

/**
 * How a group rule opens, to make another like it: "@media (hover: hover)", "@layer utilities"; null for one that
 * isn't made again, whose rules are read through. A scope without a root is rooted where its sheet's owner sits, as
 * a sheet of the kit's own beside it is too.
 */
const openingOf = (rule) => {
	const kind = rule.constructor?.name;
	if (GROUPS[kind]) return rule.conditionText === undefined ? null : `@${GROUPS[kind]} ${rule.conditionText}`;
	if (kind === "CSSLayerBlockRule") return rule.name ? `@layer ${rule.name}` : "@layer";
	if (kind === "CSSScopeRule") return `@scope${rule.start ? ` (${rule.start})` : ""}${rule.end ? ` to (${rule.end})` : ""}`;
	if (kind === "CSSStartingStyleRule") return "@starting-style";
	return null;
};

/** Text inside group openings, outermost first. */
const within = (openings, text) => openings.reduceRight((inner, opening) => `${opening} { ${inner} }`, text);

/** A rule again with each state in its selectors (its own and those of the rules nested in it) as its class. */
const heldCopyOf = (rule) => {
	if (rule.selectorText !== undefined) {
		const body = [rule.style.cssText, ...[...(rule.cssRules ?? [])].map(heldCopyOf)].filter(Boolean);
		return `${asHeld(rule.selectorText)} { ${body.join(" ")} }`;
	}
	if (rule.constructor?.name === "CSSNestedDeclarations") return rule.style.cssText;
	const opening = rule.cssRules ? openingOf(rule) : null;
	return opening ? `${opening} { ${[...rule.cssRules].map(heldCopyOf).join(" ")} }` : rule.cssText;
};

/**
 * Where the rules about a state are, in `rules` (a sheet's, or those nested in a rule): each rule whose own selector
 * is the first about a state, from the sheet down, as { rule, index, copies }, `index` its place in its list. Its copy
 * goes in just after it. `copies` are the rules in it that set something: [{ text, selector, original }], `selector`
 * whole and with the classes, `text` under every condition and layer it's in, for a sheet the copy can't go into.
 */
const spotsOf = (rules, parent = null, openings = [], spot = null, out = []) => {
	for (let index = 0; index < rules.length; index += 1) {
		const rule = rules[index];
		const own = rule.selectorText;
		// Declarations after a nested rule, or under a condition in one: they go with that rule's selector.
		const loose = own === undefined && rule.constructor?.name === "CSSNestedDeclarations";
		if (own === undefined && !loose) {
			if (!rule.cssRules) continue;
			const opening = openingOf(rule);
			spotsOf(rule.cssRules, parent, opening ? [...openings, opening] : openings, spot, out);
			continue;
		}
		const whole = loose ? parent : wholeSelector(own, parent);
		let here = spot;
		if (!here && !loose && STATEFUL.test(own)) {
			here = { rule, index, copies: [] };
			out.push(here);
		}
		if (here && whole && STATEFUL.test(whole) && rule.style?.length) {
			// Of a list (".shop:hover .menu, .account.open .panel"), only those about a state.
			const original = selectorsOf(whole)
				.filter((one) => STATEFUL.test(one))
				.join(", ");
			const selector = asHeld(original);
			here.copies.push({ text: within(openings, `${selector} { ${rule.style.cssText} }`), selector, original });
		}
		if (!loose && rule.cssRules?.length) spotsOf(rule.cssRules, whole, openings, here, out);
	}
	return out;
};

/**
 * Puts a copy in just after a spot's rule, in the same list; what to take out again ({ container, rule, at }), or
 * null where it won't go. The rule is looked for only when the list has changed since the walk: a sheet of thousands
 * of rules, hundreds of them about a hover, is never searched through for each.
 */
const putAfter = ({ rule, index }, text) => {
	const container = rule.parentRule ?? rule.parentStyleSheet;
	try {
		const list = container.cssRules;
		const at = (list[index] === rule ? index : indexOf(list, rule)) + 1;
		if (!at) return null;
		container.insertRule(text, at);
		return { container, rule: container.cssRules[at], at };
	} catch {
		return null;
	}
};

/** A sheet of the kit's own just after `sheet`, under its media, for the copies that can't go into it. */
const sheetBeside = (sheet, text) => {
	const style = document.createElement("style");
	style.dataset.contextpen = "held";
	if (sheet.media?.mediaText) style.media = sheet.media.mediaText;
	style.textContent = text;
	try {
		sheet.ownerNode.after(style);
	} catch {
		// A sheet whose owner has no place beside it (an <?xml-stylesheet?>): the end of the page's head.
		(document.head ?? document.documentElement).append(style);
	}
	return style;
};

/**
 * Copies a sheet's rules about a state: each just after its rule where the sheet takes it, the rest in a sheet of the
 * kit's own beside it. What went in is added to `inserted`; answers { spots, beside } (`beside` that sheet, or null),
 * or null for another site's sheet, whose rules can't be read.
 */
const copySheet = (sheet, inserted) => {
	let spots;
	try {
		spots = spotsOf(sheet.cssRules);
	} catch {
		return null;
	}
	const inPlace = !keptByIndex(sheet);
	// From the last up, so a copy going in doesn't move the rules above it, where the walk found them.
	const left = [];
	for (const spot of [...spots].reverse()) {
		if (!spot.copies.length) continue;
		const put = inPlace ? putAfter(spot, heldCopyOf(spot.rule)) : null;
		if (put) inserted.push(put);
		else left.unshift(...spot.copies.map((copy) => copy.text));
	}
	// Beside its sheet, the copies weigh against the page's other sheets as their rules do.
	return { spots, beside: left.length ? sheetBeside(sheet, left.join("\n")) : null };
};

/** The holder for a page; `host` is the kit's own element, whose events go through as they are. */
export const createHold = ({ host, isOurs }) => {
	let held = null;

	const release = () => {
		if (!held) return;
		held.rewritten.disconnect();
		// The last put in first, so each copy is where it went in, unless the page has changed its sheet since.
		for (const { container, rule, at } of [...held.inserted].reverse()) {
			try {
				const list = container.cssRules;
				const now = list[at] === rule ? at : indexOf(list, rule);
				if (now >= 0) container.deleteRule(now);
			} catch {
				// Its sheet is gone from the page meanwhile.
			}
		}
		for (const { beside } of held.sheets) beside?.remove();
		held.stillStyle?.remove();
		for (const [element, name] of held.classed) element.classList.remove(name);
		for (const element of held.still) element.removeAttribute(STILL);
		for (const animation of held.paused) {
			if (isCssAnimation(animation)) continue;
			try {
				animation.play();
			} catch {
				// Gone with its element meanwhile.
			}
		}
		for (const kind of LEAVING) window.removeEventListener(kind, held.shield, true);
		held = null;
	};

	/** Holds the hover of `hover` (and what holds it) and the focus of `focus`, as they are now. */
	const hold = ({ hover = null, focus = null }) => {
		release();
		const inserted = [];
		const sheets = [];
		const copies = [];
		// The sheets as they are before any of the kit's own goes in beside one.
		for (const sheet of [...document.styleSheets]) {
			// One the page has turned off (an alternate style) styles nothing, held or not.
			if (sheet.disabled || sheet.ownerNode?.dataset?.contextpen) continue;
			const copied = copySheet(sheet, inserted);
			if (!copied) continue;
			sheets.push({ owner: sheet.ownerNode, sheet, beside: copied.beside });
			const file = sheet.href ?? "a <style> in the page";
			for (const spot of copied.spots) for (const copy of spot.copies) copies.push({ ...copy, file });
		}
		// A <style> a script writes again (a CSS runtime building its text afresh for the classes the hold puts on, a
		// dev server's update) is a new sheet, without the copies: they go into it as they went into the old one.
		const rewritten = new MutationObserver(() => {
			for (const one of sheets) {
				const now = one.owner.sheet;
				if (!now || now === one.sheet) continue;
				one.beside?.remove();
				one.sheet = now;
				one.beside = copySheet(now, inserted)?.beside ?? null;
			}
		});
		for (const { owner } of sheets) if (owner?.localName === "style") rewritten.observe(owner, { childList: true, characterData: true, subtree: true });
		const classed = [];
		const add = (element, name) => {
			if (!element || isOurs(element) || element.classList.contains(name)) return;
			element.classList.add(name);
			classed.push([element, name]);
		};
		for (let node = hover; node && node !== document.documentElement; node = node.parentElement) add(node, "contextpen-hover");
		if (focus) {
			add(focus, "contextpen-focus");
			for (let node = focus; node && node !== document.documentElement; node = node.parentElement) add(node, "contextpen-focus-within");
		}
		const paused = document.getAnimations().filter((animation) => {
			const target = animation.effect?.target;
			return animation.playState === "running" && animation.id !== REPLAY && target && !isOurs(target) && target.getRootNode?.() === document;
		});
		// A CSS animation is held by its play state, which the page's own takes back when let go; a script's
		// animation, or a transition, has none to take back, and is paused itself.
		const still = new Set();
		for (const animation of paused) {
			if (isCssAnimation(animation)) still.add(animation.effect.target);
			else animation.pause();
		}
		let stillStyle = null;
		if (still.size) {
			for (const element of still) element.setAttribute(STILL, "");
			stillStyle = document.createElement("style");
			stillStyle.dataset.contextpen = "held";
			stillStyle.textContent = STILL_RULE;
			(document.head ?? document.documentElement).append(stillStyle);
		}
		// The pointer leaving for the pen, or the focus going to a note: the page isn't told, so its menu stays open.
		const shield = (event) => {
			if (!event.composedPath().includes(host)) event.stopImmediatePropagation();
		};
		for (const kind of LEAVING) window.addEventListener(kind, shield, true);
		// The rules that style it now, for the words: those whose copy matches it or what holds it.
		const chain = [];
		for (let node = hover ?? focus; node && node !== document.documentElement; node = node.parentElement) chain.push(node);
		if (focus && hover) chain.push(focus);
		const under = (selector) => {
			try {
				return Boolean((hover ?? focus)?.querySelector(selector));
			} catch {
				return false;
			}
		};
		// What styles it and what's in it now: a menu that opens under it is the state too.
		const rules = copies
			.filter((copy) => chain.some((element) => safeMatches(element, copy.selector)) || under(copy.selector))
			.slice(0, 4)
			.map(({ original, file }) => ({ selector: original, file }));
		held = { sheets, inserted, rewritten, stillStyle, classed, paused, still, shield, hover, focus, rules, copies: copies.length };
		return held;
	};

	return { hold, release, held: () => held };
};
