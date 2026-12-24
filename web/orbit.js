/**
 * ContextPen's mark, Orbit: your arc (blue) and Claude's (red) round the point you both mean.
 *
 * It's also how the plugin shows what's going on, as a class on the mark:
 * - none: at rest;
 * - working: Claude's arc circles your point while Claude works, and yours holds still;
 * - loading: both arcs turn while a page connects;
 * - sent: Claude's arc swings round once, and the point answers, when marks reach Claude;
 * - intro: the mark draws itself once, your arc then Claude's.
 *
 * Shared by the kit, the canvas, the viewer and the hub's pages.
 */
export const ORBIT_PATHS = {
	you: "M60.5 31.8A21 21 0 1 1 30.3 42.8",
	claude: "M32.5 80.3A35 35 0 1 1 82.9 62",
};

/** The mark as SVG markup, at a size in pixels. */
export const orbitSvg = ({ size = 16, label = null, state = "" } = {}) =>
	`<svg class="cp-orbit${state ? ` ${state}` : ""}" viewBox="0 0 100 100" width="${size}" height="${size}" ${
		label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'
	}><path class="claude" pathLength="1" d="${ORBIT_PATHS.claude}"/><path class="you" pathLength="1" d="${ORBIT_PATHS.you}"/><circle class="point" cx="50" cy="50" r="7"/></svg>`;

export const ORBIT_CSS = `
.cp-orbit { overflow: visible; flex: none; display: block; }
.cp-orbit path { fill: none; stroke-width: 7; stroke-linecap: round; transform-box: view-box; transform-origin: 50px 50px; }
.cp-orbit .you { stroke: var(--cp-you, #2563eb); }
.cp-orbit .claude { stroke: var(--cp-claude, #f52a65); }
.cp-orbit .point { fill: var(--cp-point, currentColor); transform-box: fill-box; transform-origin: center; }
.cp-orbit.working .claude, .cp-orbit.loading .claude { animation: cp-orbit-turn 1.1s linear infinite; }
.cp-orbit.loading .you { animation: cp-orbit-turn 1.7s linear infinite reverse; }
.cp-orbit.sent .claude { animation: cp-orbit-turn 0.7s cubic-bezier(0.2, 0.75, 0.2, 1); }
.cp-orbit.sent .point { animation: cp-orbit-answer 0.36s 0.48s ease-in-out; }
.cp-orbit.intro path { stroke-dasharray: 1 1.01; animation: cp-orbit-draw 0.7s cubic-bezier(0.55, 0.08, 0.3, 1) both; }
.cp-orbit.intro .claude { animation-duration: 0.82s; animation-delay: 0.52s; }
.cp-orbit.intro .point { animation: cp-orbit-pop 0.3s 1.26s ease-out both; }
@keyframes cp-orbit-turn { to { transform: rotate(360deg); } }
@keyframes cp-orbit-answer { 50% { transform: scale(1.4); } }
@keyframes cp-orbit-draw { from { stroke-dashoffset: 1.01; } to { stroke-dashoffset: 0; } }
@keyframes cp-orbit-pop { from { transform: scale(0); } 60% { transform: scale(1.22); } to { transform: scale(1); } }
@keyframes cp-orbit-breathe { 50% { opacity: 0.4; } }
@media (prefers-reduced-motion: reduce) {
	.cp-orbit.working .claude, .cp-orbit.loading .claude, .cp-orbit.loading .you { animation: cp-orbit-breathe 1.6s ease-in-out infinite; }
	.cp-orbit.sent .claude, .cp-orbit.sent .point, .cp-orbit.intro path, .cp-orbit.intro .point { animation: none; }
}
`;

/** The mark's state: working, loading, or at rest. */
export const setOrbitState = (svg, state) => {
	if (!svg) return;
	svg.classList.toggle("working", state === "working");
	svg.classList.toggle("loading", state === "loading");
};

/** The "sent" swing, once, on a mark already showing. */
export const swingOrbit = (svg) => {
	if (!svg) return;
	svg.classList.remove("sent");
	void svg.getBoundingClientRect();
	svg.classList.add("sent");
	clearTimeout(svg.swingTimer);
	svg.swingTimer = setTimeout(() => svg.classList.remove("sent"), 1000);
};
