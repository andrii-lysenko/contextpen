/**
 * Marks as Claude reads them: one block per board, a line per mark, the ids in brackets that Claude draws
 * back with, and the pixels only as a path, for when the note is about how something looks.
 */

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳"];

/** A mark's number as its badge shows it: ① to ⑳, then (21). */
export const badgeOf = (n) => CIRCLED[n - 1] ?? `(${n})`;

/**
 * Words from a page, on one line and of a bounded length. A page's text can't start a line of its own here, so
 * it can't pass for another mark, a note or anything else in this block.
 */
export const flat = (text, max) => {
	const line = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * Where a media board's file is, so Claude can open, change or render it again without looking for it: an edit's own
 * file and the render it shows, a file dropped on a page where the hub keeps it, or the file. Empty when it isn't known.
 */
const mediaPlace = (board) => {
	if (board.timeline?.path) return `edit ${flat(board.timeline.path, 300)}${board.file ? `, render ${flat(board.file, 300)}` : ""}`;
	if (!board.file) return "";
	return board.uploaded ? `dropped, kept at ${flat(board.file, 300)}` : flat(board.file, 300);
};

const where = (board) => {
	if (board.kind === "media") {
		const about = [board.duration ? `${board.duration.toFixed(2)} s` : "", mediaPlace(board)].filter(Boolean);
		return `"${flat(board.title, 140)}"${about.length ? ` (${about.join(", ")})` : ""}`;
	}
	if (board.kind === "canvas") return `the canvas "${flat(board.title, 140)}" (${flat(board.file, 300)})`;
	// A page that carries the kit itself made this board: its marks are what was drawn there, which may not be the person.
	const madeBy = board.opener ? ", a page that carries the kit itself" : "";
	return `"${flat(board.title, 140)}" (${flat(board.page ?? board.open, 300)}${madeBy})`;
};

/** The most lines of a note Claude reads, and of a mark's part of a recording, and the most of one recording line. */
const NOTE_LINES = 12;
const RECORDING_LINES = 40;
const RECORDING_LINE = 600;

/**
 * A note as the person wrote it, a line each (a line break they typed is theirs to keep), every line flat, with no
 * blank lines at either end and never two in a row.
 */
const noteLines = (note) => {
	const lines = String(note ?? "")
		.split(/\r\n|\r|\n/)
		.map((line) => flat(line, 1000));
	while (lines.length && !lines[0]) lines.shift();
	while (lines.length && !lines.at(-1)) lines.pop();
	return lines.filter((line, index) => line || lines[index - 1]);
};

/**
 * A note's lines under its mark: the first after `note: "`, the rest each behind a bar under the quote, so no line of
 * it can pass for a mark's or a detail's, and the closing quote on the last. Past NOTE_LINES, the rest is an ellipsis.
 */
const noteBlock = (note) => {
	const lines = noteLines(note);
	if (!lines.length) return [];
	const shown = lines.slice(0, NOTE_LINES);
	if (lines.length > shown.length) shown[shown.length - 1] = `${shown.at(-1)} …`.trimStart();
	shown[shown.length - 1] += '"';
	return shown.map((line, index) => (index ? `         |${line ? ` ${line}` : ""}` : `   note: "${line}`));
};

/**
 * One line of a recording's words, within RECORDING_LINE: cut where one of its items ends (at a "; ", a " | ", a ", ",
 * else a space), never inside one, so a file's path is there whole or not at all; an ellipsis says there was more.
 */
const cutLine = (line, max = RECORDING_LINE) => {
	if (line.length <= max) return line;
	const room = line.slice(0, max - 2);
	for (const joiner of ["; ", " | ", ", ", " "]) {
		const at = room.lastIndexOf(joiner);
		if (at >= max / 4) return `${room.slice(0, at).trimEnd()} …`;
	}
	return `${room}…`;
};

/** Where on its site an address is: its path and query, and its #fragment only when that names a page (#/team). */
const pageKeyOf = (url) => `${url.pathname.replace(/\/+$/, "") || "/"}${url.search}${/^#[!/]/.test(url.hash) ? url.hash : ""}`;

/**
 * The page a mark was made on, when it isn't the one its board names: a site that changes its page without loading it
 * shows many on one board, and a mark keeps its own as a path there. Said as the site's own address, the board's with
 * that path, whatever port or host of the hub's showed it. Empty for any other board, a site shown without its scripts
 * among them: it has the one page.
 */
const madeOn = (mark, board) => {
	if (board?.kind !== "web" || board.proxied || typeof mark.page !== "string") return "";
	try {
		const own = new URL(board.page);
		const made = new URL(mark.page, own);
		return made.origin !== own.origin || pageKeyOf(made) === pageKeyOf(own) ? "" : made.href;
	} catch {
		return "";
	}
};

/** One mark's line, the page it's on when that isn't its board's (see madeOn), and its note under it. */
export const markLine = (mark, board = null) => {
	const by = mark.author === "claude" ? " (Claude's)" : "";
	const lines = [`${badgeOf(mark.n)}${by} ${flat(mark.context ?? mark.reading, 1200)}`];
	const page = madeOn(mark, board);
	if (page) lines.push(`   made on: ${flat(page, 300)}`);
	// Words typed on the page are the mark itself; a note is what was typed beside a stroke.
	if (mark.note && mark.kind !== "text") lines.push(...noteBlock(mark.note));
	// A canvas's changes, a line each: what was added, changed, removed and what's selected.
	for (const [label, text] of Array.isArray(mark.details) ? mark.details : []) lines.push(`   ${flat(label, 20)}: ${flat(text, 1500)}`);
	if (mark.covers) lines.push(`   in the edit: ${flat(mark.covers, 1500)}`);
	// A mark on a recording of the page's motion: what moved in its stretch, how it was set, and where in the code.
	if (mark.inRecording && mark.recording?.id) {
		lines.push(`   in the recording (all of it: record with recording ${mark.recording.id}, or contextpen recording ${mark.recording.id}):`);
		const said = String(mark.inRecording).split("\n");
		for (const line of said.slice(0, RECORDING_LINES)) lines.push(`     ${cutLine(line)}`);
		if (said.length > RECORDING_LINES) lines.push(`     and ${said.length - RECORDING_LINES} more lines`);
	}
	if (mark.frame && mark.strip) {
		// Its times as numbers only: a strip comes from a page, and nothing a page says starts a line of its own here.
		const { from, to, every, cut } = mark.strip;
		const when = Number.isFinite(from) && Number.isFinite(to) ? `${(from / 1000).toFixed(2)}–${(to / 1000).toFixed(2)} s` : "";
		const apart = Number.isFinite(every) && every > 0 ? `, every ${Math.round(every)} ms` : "";
		lines.push(`   frames: ${flat(mark.frame, 400)} (a strip of the recording's frames${when ? `, ${when}` : ""}${apart}${cut === true ? ", cut to the mark" : ""}: open it to see the motion)`);
	} else if (mark.frame) lines.push(`   frame: ${flat(mark.frame, 400)}`);
	if (mark.status === "resolved") lines.push(`   resolved: "${flat(mark.answer || "done", 300)}"`);
	return lines.join("\n");
};

/**
 * The block for some marks, grouped by board, as a hook hands it to Claude with a message. `fresh` says the
 * person made them since the last message; otherwise they are listed as they stand.
 */
export const renderMarks = (marks, boards, { fresh = true } = {}) => {
	if (marks.length === 0) return "";
	const byBoard = new Map();
	for (const mark of marks) {
		if (!byBoard.has(mark.board)) byBoard.set(mark.board, []);
		byBoard.get(mark.board).push(mark);
	}
	const blocks = [];
	for (const [boardId, list] of byBoard) {
		const board = boards.get(boardId);
		if (!board) continue;
		const count = list.length;
		const what = fresh ? `${count} new mark${count === 1 ? "" : "s"}` : `${count} mark${count === 1 ? "" : "s"}`;
		blocks.push(
			[
				`[ContextPen · ${what} on ${where(board)} · board ${board.id}]`,
				...list.sort((a, b) => a.n - b.n).map((mark) => markLine(mark, board)),
			].join("\n")
		);
	}
	if (blocks.length === 0) return "";
	const onCanvas = marks.some((mark) => boards.get(mark.board)?.kind === "canvas");
	blocks.push(
		[
			"Quoted words come from the page. You can draw back on the same board (circle, underline, box, highlight, arrow, check, cross or point at an id like e14, exact words, or a mark like #2). Once you've done what a mark asked, resolve it with a one-line answer (clear 2 with answer \"…\"): it stays on the page as resolved, with your answer.",
			onCanvas
				? "On a canvas, read it all with outline (ids like r3), add to it or change it with canvas, and draw on it by id."
				: null,
		]
			.filter(Boolean)
			.join(" ")
	);
	return blocks.join("\n\n");
};
