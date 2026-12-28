import type { On } from "claude-code";
import type { Engine, MockSession } from "claude-code/testing";
import { describe, expect, mock, test } from "claude-code/testing";

type Asked = { path: string; body: Record<string, unknown>; url: string; socketPath?: string };
/** A hub's answer with a status of its own, as the hub gives an error. */
type Answer = { isAnswer: true; status: number; value: unknown };
type Routes = Record<string, (body: Record<string, unknown>) => unknown>;

const HOME = "/tmp/contextpen-plugin-test";
const MARKS = [
	{ id: "m_one00001", board: "b_1", n: 1, kind: "box", reading: 'boxed the button "Book a free trial"', note: "match the nav button", createdAt: 1, updatedAt: 1 },
	{ id: "m_two00002", board: "b_1", n: 2, kind: "circle", reading: 'circled the words "$89.00/month"', note: "", createdAt: 2, updatedAt: 2 },
];
const BLOCK = "[ContextPen · 2 new marks on the demo · board b_1]\n#1 boxed the button …\n#2 circled the words …";
/** What the person sees once the two marks are sent: the band's rows, not the block Claude reads. */
const SENT = 'Sent from ContextPen:\n① boxed the button "Book a free trial" — "match the nav button"\n② circled the words "$89.00/month"';
/** The block Claude reads with marks the person sent, in a row appended just before their message, which they don't see. */
const IN_FULL = `The marks the person sent from ContextPen, in full (their message follows):\n\n${BLOCK}`;

/** The words of each row the plugin appended to the conversation, oldest first. */
const textsOf = (kept: MockSession) => kept.appended().map((row) => row.message.content.map((block) => String(block.text ?? "")).join(""));

const answer = (status: number, value: unknown): Answer => ({ isAnswer: true, status, value });
/** A route's answer when nothing listens on the hub's port: the connection is refused. */
const REFUSED = { isRefused: true } as const;
const isAnswer = (value: unknown): value is Answer => typeof value === "object" && value !== null && (value as { isAnswer?: unknown }).isAnswer === true;

/** The hub, in memory: answers the plugin's requests by path (a route may take its time), and keeps what it was asked. */
const fakeHub = (on: On, routes: Routes) => {
	const asked: Asked[] = [];
	on("http.fetch", async (_$, e) => {
		const path = new URL(e.url).pathname;
		const body = typeof e.init?.body === "string" ? (JSON.parse(e.init.body) as Record<string, unknown>) : {};
		asked.push({ path, body, url: e.url, socketPath: e.init?.socketPath });
		const route = routes[path];
		const out = route ? await route(body) : answer(404, { error: `no route ${path}` });
		if (out === REFUSED) return { deny: "connect ECONNREFUSED 127.0.0.1:4710" };
		const { status, value } = isAnswer(out) ? out : { status: 200, value: out };
		const ok = status >= 200 && status < 300;
		return { value: { status, ok, headers: {}, text: typeof value === "string" ? value : JSON.stringify(value) } };
	});
	return asked;
};

/** A promise the test opens when it's ready: a hub that stalls until then. */
const stall = () => {
	let open = () => {};
	const gate = new Promise<void>((done) => {
		open = done;
	});
	return { gate, open };
};

const HEALTH = { service: "contextpen-hub", version: "", home: HOME, socket: "", pagePort: 4711 };
const TAKE = { count: 2, text: BLOCK, lease: "l_test", ids: MARKS.map((mark) => mark.id) };

type World = { toasts: string[]; submitted: { text: string; context: readonly string[] }[] };

/** A session of the plugin, its world mocked: a clock, a store that has already welcomed, a data folder. */
const session = async ($: Engine, on: On, surface: "terminal" | "desktop", env: Record<string, string> = {}) => {
	const clock = mock.clock(on);
	mock.store(on, { welcomed: true });
	mock.env(on, { CONTEXTPEN_HOME: HOME, HOME: "/tmp", ...env });
	on("session.cwd", () => ({ value: "/projects/rhythmery" }));
	on("session.surfaces", () => ({ value: [surface] }));
	on("session.start", (_$, e) => ({ cwd: e.cwd }));
	await $.session.start({ cwd: "/projects/rhythmery", surface, isInteractive: true });
	return clock;
};

/**
 * What the plugin shows and hands on: its toasts, its status line (to `onStatus`) and the prompts it submits, with
 * their context; and Claude's turns.
 */
const watch = (on: On, options: { drop?: string; onStatus?: (text: string | undefined) => void } = {}): World => {
	const world: World = { toasts: [], submitted: [] };
	on("ui.toast", (_$, e) => {
		world.toasts.push(e.text);
		return { value: undefined };
	});
	on("ui.status", (_$, e) => {
		options.onStatus?.(e.text);
		return { value: undefined };
	});
	on("prompt.submit", (_$, e) => {
		world.submitted.push({ text: e.text, context: e.context ?? [] });
		return options.drop ? { drop: options.drop } : { text: e.text };
	});
	on("turn.start", (_$, e) => ({ turnId: e.turnId }));
	on("turn.complete", (_$, e) => ({ text: e.answer }));
	on("turn.step", async function* (_$, e) {
		return { turnId: e.turnId, index: e.index, answer: "", toolUses: [], stopReason: "end_turn" as const, usage: null };
	});
	return world;
};

/** One model request of the main loop, read to its end. */
const step = async ($: Engine, index: number) => {
	const stream = $.turn.step({ turnId: "t_1", index, model: "claude", messageCount: 4 + index });
	for await (const _chunk of stream) {
		// The response's pieces: none matter here.
	}
};

const finish = ($: Engine, reason: "answer" | "aborted") =>
	$.turn.complete({ answer: "Done.", durationMs: 1_000, isAborted: reason === "aborted", turnId: "t_1", reason });

const BAND = (isWorking = false) => ({ hasSurvey: false, isWorking, maxRows: 12, bodyColumns: 100 }) as never;

/** /contextpen as the person types it at the prompt. */
const contextpen = ($: Engine, args: string) =>
	$.command.run({ command: "contextpen", args, origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 100 } } as Parameters<Engine["command"]["run"]>[0]);

const ran = (exitCode: number, stderr = "") => ({ value: { exitCode, stdout: "", stderr, isStdoutTruncated: false, isStderrTruncated: false } });

/** The plugin's manifest, which the session reads its version from; no other file is there. */
const manifest = (on: On, version: string) =>
	on("fs.read", (_$, e) => (e.path.endsWith("/.claude-plugin/plugin.json") ? { value: JSON.stringify({ version }) } : { deny: `no file at ${e.path}` }));

const resultOf = (done: unknown) => String((done as { result?: unknown }).result);

const acked = (asked: Asked[], lease: string) => asked.some((request) => request.path === "/api/marks/ack" && request.body.lease === lease);

describe("the band above the prompt", () => {
	for (const surface of ["terminal", "desktop"] as const) {
		test(`shows the waiting marks, and Send gives them to Claude (${surface})`, async ($, on) => {
			const world = watch(on);
			const kept = mock.session(on);
			const asked = fakeHub(on, {
				"/api/health": () => HEALTH,
				"/api/inbox": () => ({ marks: MARKS, sends: [] }),
				"/api/marks/take": () => TAKE,
				"/api/marks/ack": () => ({ count: 2 }),
			});
			const clock = await session($, on, surface);
			await clock.advance(1_000);

			const ui = await $.ui.mount({ plugin: "contextpen", surface, component: "AbovePrompt", props: BAND() });
			expect((await ui.find({ text: "2 marks" }))?.text).toContain("2 marks");
			expect(await ui.find({ text: /Book a free trial/ })).toBeDefined();
			expect(await ui.find({ key: "send-all" })).toBeDefined();
			expect(await ui.find({ key: "clear" })).toBeDefined();

			await ui.press({ key: "send-all" });
			// The person sees their marks as the band showed them; Claude reads the whole block in the row before it.
			expect(world.submitted.map((one) => one.text)).toEqual([SENT]);
			expect(textsOf(kept)).toEqual([IN_FULL]);
			expect(asked.find((request) => request.path === "/api/marks/take")?.body).toMatchObject({ willAck: true, leaseMs: 120_000 });
			expect(acked(asked, "l_test")).toBe(true);
			expect(world.toasts).toContain("Your 2 marks went to Claude");
			await ui.unmount();
		});
	}

	test("a page's Send gives its marks to Claude, taken for that send and confirmed, and only once", async ($, on) => {
		const world = watch(on);
		const kept = mock.session(on);
		const sends = [{ id: "s_page1", board: "b_1", at: 1 }];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends }),
			"/api/marks/take": () => ({ ...TAKE, lease: "l_page" }),
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "desktop");
		await clock.advance(1_000);
		// The page's Send: the marks go to Claude now, taken for that board and that send, and confirmed.
		expect(world.submitted.map((one) => one.text)).toEqual([SENT]);
		expect(textsOf(kept)).toEqual([IN_FULL]);
		const take = asked.find((request) => request.path === "/api/marks/take");
		expect(take?.body).toMatchObject({ board: "b_1", send: "s_page1" });
		expect(acked(asked, "l_page")).toBe(true);
		// The same send seen again is handled once.
		await clock.advance(2_000);
		expect(world.submitted.length).toBe(1);
	});

	test("one mark sent reads as one line, and a mark the band didn't show as a count", async ($, on) => {
		const world = watch(on);
		let take: Record<string, unknown> = { count: 1, text: BLOCK, lease: "l_one", ids: ["m_one00001"] };
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => take,
			"/api/marks/ack": () => ({ count: 1 }),
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-m_one00001" });
		expect(world.submitted.at(-1)?.text).toBe('Sent from ContextPen: ① boxed the button "Book a free trial" — "match the nav button"');
		take = { count: 3, text: BLOCK, lease: "l_three", ids: ["m_elsewhere"] };
		await ui.press({ key: "send-all" });
		expect(world.submitted.at(-1)?.text).toBe("Sent from ContextPen: 3 marks");
		await ui.unmount();
	});

	test("where no row can be appended, a Send's block goes in the message, after the line the person sees", async ($, on) => {
		const world = watch(on);
		// A plugin above refuses the row, as an organization's policy may.
		on("session.append", { door: "note" }, () => ({ deny: "no rows from plugins here" }));
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => TAKE,
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-all" });
		expect(world.submitted.map((one) => one.text)).toEqual([`${SENT}\n\n${BLOCK}`]);
		expect(world.toasts).toContain("Your 2 marks went to Claude");
		await ui.unmount();
	});

	test("lists the marks sent as the band showed them, though a poll takes them off it while they go", async ($, on) => {
		let isTaken = false;
		const emptied = stall();
		const world = watch(on, {
			// The band's count leaving the status line says a poll has emptied the band.
			onStatus: (text) => {
				if (isTaken && text === undefined) emptied.open();
			},
		});
		const kept = mock.session(on);
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: isTaken ? [] : MARKS, sends: [] }),
			"/api/marks/take": async () => {
				isTaken = true;
				// The hub holds them now: a poll answered meanwhile hears they no longer wait.
				await emptied.gate;
				return TAKE;
			},
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		const pressed = ui.press({ key: "send-all" });
		await clock.settle();
		await clock.advance(1_000);
		await pressed;
		expect(world.submitted.map((one) => one.text)).toEqual([SENT]);
		expect(textsOf(kept)).toEqual([IN_FULL]);
		await ui.unmount();
	});

	test("says marks wait for Send while Claude works", async ($, on) => {
		watch(on);
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: MARKS.slice(0, 1), sends: [] }) });
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND(true) });
		expect(await ui.find({ text: "wait until you send them" })).toBeDefined();
		await ui.unmount();
	});

	for (const surface of ["terminal", "desktop"] as const) {
		test(`Clear asks for a second press, then clears and says how many (${surface})`, async ($, on) => {
			const world = watch(on);
			const asked = fakeHub(on, {
				"/api/health": () => HEALTH,
				"/api/inbox": () => ({ marks: MARKS, sends: [] }),
				"/api/clear": () => ({ cleared: 2, marks: MARKS }),
			});
			const clock = await session($, on, surface);
			await clock.advance(1_000);
			const ui = await $.ui.mount({ plugin: "contextpen", surface, component: "AbovePrompt", props: BAND() });

			await ui.press({ key: "clear" });
			expect((await ui.find({ key: "clear" }))?.props.label).toBe("Clear 2? press again");
			expect(asked.some((request) => request.path === "/api/clear")).toBe(false);
			// Left alone, it goes back to one press.
			await clock.advance(3_000);
			expect((await ui.find({ key: "clear" }))?.props.label).toBe("Clear");
			expect(asked.some((request) => request.path === "/api/clear")).toBe(false);

			await ui.press({ key: "clear" });
			await ui.press({ key: "clear" });
			expect(asked.find((request) => request.path === "/api/clear")?.body).toMatchObject({ ids: MARKS.map((mark) => mark.id), by: "person" });
			expect(world.toasts).toContain("Cleared 2 marks");
			await ui.unmount();
		});
	}

	test("Clear starts disarmed when the session starts again, as it does after a reload", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: MARKS, sends: [] }), "/api/clear": () => ({ cleared: 2 }) });
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "clear" });
		expect((await ui.find({ key: "clear" }))?.props.label).toBe("Clear 2? press again");
		// A reload keeps the session's values but drops the module's timers, the one that disarms Clear among them.
		await $.session.start({ cwd: "/projects/rhythmery", surface: "terminal", isInteractive: true });
		expect((await ui.find({ key: "clear" }))?.props.label).toBe("Clear");
		await ui.press({ key: "clear" });
		expect(asked.some((request) => request.path === "/api/clear")).toBe(false);
		await ui.unmount();
	});
});

describe("marks sent while Claude works", () => {
	// A session appends them to the running turn, and its next request carries them.
	test("join the turn, and count as sent once its next request carries them", async ($, on) => {
		const world = watch(on);
		const kept = mock.session(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => ({ ...TAKE, lease: "l_turn" }),
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "desktop");
		await $.turn.start({ text: "Tidy the pricing section", turnId: "t_1" });
		await step($, 0);
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "desktop", component: "AbovePrompt", props: BAND(true) });
		await ui.press({ key: "send-all" });
		await ui.unmount();
		expect(textsOf(kept)).toEqual([`While you were working, the person sent:\n\n${BLOCK}`]);
		expect(world.toasts).toContain("Your 2 marks will reach Claude in this turn");
		expect(acked(asked, "l_turn")).toBe(false);
		// The turn's next request carries them: they're sent, and its end has nothing left to send.
		await step($, 1);
		await clock.settle();
		expect(acked(asked, "l_turn")).toBe(true);
		expect(world.toasts).toContain("Claude has your 2 marks");
		await finish($, "answer");
		await clock.settle();
		expect(world.submitted).toEqual([]);
	});

	test("that can't join the turn are given back at once, and say why", async ($, on) => {
		const world = watch(on);
		// A plugin above refuses the row, as an organization's policy may.
		on("session.append", { door: "note" }, () => ({ deny: "no rows from plugins here" }));
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => ({ ...TAKE, lease: "l_deny" }),
			"/api/marks/release": () => ({ count: 2 }),
		});
		const clock = await session($, on, "desktop");
		await $.turn.start({ text: "Tidy the pricing section", turnId: "t_1" });
		await step($, 0);
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "desktop", component: "AbovePrompt", props: BAND(true) });
		await ui.press({ key: "send-all" });
		await ui.unmount();
		// Held for the turn's next request, which a long tool run can keep back for minutes.
		expect(asked.find((request) => request.path === "/api/marks/take")?.body).toMatchObject({ willAck: true, leaseMs: 600_000 });
		expect(asked.find((request) => request.path === "/api/marks/release")?.body).toEqual({ lease: "l_deny" });
		expect(acked(asked, "l_deny")).toBe(false);
		expect(world.toasts).toContain("Your 2 marks couldn't join Claude's turn: no rows from plugins here");
		// Nothing is left for the turn's next request or its end to send.
		await step($, 1);
		await finish($, "answer");
		await clock.settle();
		expect(world.submitted).toEqual([]);
		expect(acked(asked, "l_deny")).toBe(false);
	});

	test("go as a prompt of their own when Claude finished while they were being taken", async ($, on) => {
		const world = watch(on);
		const kept = mock.session(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": async () => {
				await finish($, "answer");
				return { ...TAKE, lease: "l_late" };
			},
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "terminal");
		await $.turn.start({ text: "Tidy the pricing section", turnId: "t_1" });
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND(true) });
		await ui.press({ key: "send-all" });
		await ui.unmount();
		expect(world.submitted.map((one) => one.text)).toEqual([SENT]);
		expect(textsOf(kept)).toEqual([IN_FULL]);
		expect(acked(asked, "l_late")).toBe(true);
		expect(world.toasts.some((toast) => toast.includes("couldn't join"))).toBe(false);
	});

	test("a turn's requests and its end send nothing when no marks joined it", async ($, on) => {
		const world = watch(on);
		const asked = fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		const clock = await session($, on, "terminal");
		await $.turn.start({ text: "Tidy", turnId: "t_1" });
		await step($, 0);
		await step($, 1);
		await finish($, "answer");
		await clock.settle();
		expect(world.submitted).toEqual([]);
		expect(asked.some((request) => request.path === "/api/marks/ack")).toBe(false);
	});
});

describe("marks that don't reach Claude", () => {
	test("a dropped prompt gives them back and says why; an older hub without release is fine", async ($, on) => {
		const world = watch(on, { drop: "A settings hook blocked the prompt" });
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => ({ ...TAKE, lease: "l_drop" }),
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-all" });
		await ui.unmount();
		expect(asked.find((request) => request.path === "/api/marks/release")?.body).toEqual({ lease: "l_drop" });
		expect(acked(asked, "l_drop")).toBe(false);
		expect(world.toasts).toContain("Your 2 marks didn't go to Claude: A settings hook blocked the prompt");
		expect(world.toasts.some((toast) => toast.startsWith("Couldn't send"))).toBe(false);
	});

	test("a Send the hub refuses says why", async ($, on) => {
		const world = watch(on);
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => answer(500, { ok: false, error: "The hub couldn't read its boards" }),
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-all" });
		await ui.unmount();
		expect(world.toasts).toContain("Couldn't send your marks: The hub couldn't read its boards");
		expect(world.submitted).toEqual([]);
	});

	test("a Send or a Clear once the hub has gone says so in plain words", async ($, on) => {
		const world = watch(on);
		let isUp = true;
		on("http.fetch", (_$, e) => {
			if (!isUp) return { deny: "connect ECONNREFUSED 127.0.0.1:4710" };
			const value = new URL(e.url).pathname === "/api/health" ? HEALTH : { marks: MARKS, sends: [] };
			return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } };
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		// The hub stops once the band shows the marks.
		isUp = false;
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-all" });
		await ui.press({ key: "clear" });
		await ui.press({ key: "clear" });
		await ui.unmount();
		// Not the engine's "contextpen: $.http.fetch: connect ECONNREFUSED 127.0.0.1:4710".
		expect(world.toasts).toEqual(["Couldn't send your marks: the hub isn't running", "Couldn't clear the marks: the hub isn't running"]);
	});

	test("a Send while marks are on their way says so", async ($, on) => {
		const world = watch(on);
		const slow = stall();
		const sends = [{ id: "s_page1", board: "b_1", at: 1 }];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends }),
			"/api/marks/take": async () => {
				await slow.gate;
				return TAKE;
			},
			"/api/marks/ack": () => ({ count: 2 }),
		});
		const clock = await session($, on, "desktop");
		// The page's Send is taking its marks.
		await clock.advance(1_000);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "desktop", component: "AbovePrompt", props: BAND() });
		await ui.press({ key: "send-all" });
		expect(world.toasts).toContain("Already sending…");
		expect(asked.filter((request) => request.path === "/api/marks/take").length).toBe(1);
		slow.open();
		await clock.settle();
		expect(world.submitted.length).toBe(1);
		await ui.unmount();
	});
});

describe("the person's own message", () => {
	test("takes the waiting marks along as context, and confirms them once it's in", async ($, on) => {
		const world = watch(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": () => ({ ...TAKE, lease: "l_typed" }),
			"/api/marks/ack": () => ({ count: 2 }),
		});
		await session($, on, "terminal");
		await $.prompt.submit({ text: "Make the button bigger", origin: { kind: "composer" }, wait: false });
		expect(world.submitted).toEqual([{ text: "Make the button bigger", context: [BLOCK] }]);
		expect(asked.find((request) => request.path === "/api/marks/ack")?.body).toEqual({ lease: "l_typed", via: "message" });
		expect(world.toasts).toContain("2 marks went with your message");
	});
});

describe("a hub that's slow to answer", () => {
	test("lets the person's message go without its marks, and gives them back once the hub takes them after all", async ($, on) => {
		const world = watch(on);
		const slow = stall();
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends: [] }),
			"/api/marks/take": async () => {
				await slow.gate;
				return TAKE;
			},
			"/api/marks/release": () => ({ count: 2 }),
		});
		const clock = await session($, on, "terminal");
		const typed = $.prompt.submit({ text: "Make the button bigger", origin: { kind: "composer" }, wait: false });
		await clock.advance(2_000);
		await typed;
		expect(world.submitted.map((one) => one.text)).toEqual(["Make the button bigger"]);
		expect(world.submitted[0]?.context).not.toContain(BLOCK);
		expect(world.toasts).toContain("ContextPen was slow to answer: your marks wait for your next message");
		expect(asked.some((request) => request.path === "/api/marks/release")).toBe(false);
		// The hub held them for a message that went without them: they wait again now, not when its hold ends.
		slow.open();
		await clock.settle();
		expect(asked.find((request) => request.path === "/api/marks/release")?.body).toEqual({ lease: "l_test" });
		expect(acked(asked, "l_test")).toBe(false);
	});

	test("says a page's Send didn't go when the hub is too slow to take its marks, and gives them back once it does", async ($, on) => {
		const world = watch(on);
		const slow = stall();
		const sends = [{ id: "s_page1", board: "b_1", at: 1 }];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: MARKS, sends }),
			"/api/marks/take": async () => {
				await slow.gate;
				return { ...TAKE, lease: "l_late" };
			},
			"/api/marks/release": () => ({ count: 2 }),
		});
		const clock = await session($, on, "desktop");
		// The poll hears of the page's Send, and the hub sits on the take past what a send waits.
		await clock.advance(1_000);
		await clock.advance(35_000);
		expect(world.toasts).toContain("Couldn't send your marks: the hub didn't answer in 35 s");
		expect(world.submitted).toEqual([]);
		expect(asked.filter((request) => request.path === "/api/marks/take").length).toBe(1);
		slow.open();
		await clock.settle();
		expect(asked.find((request) => request.path === "/api/marks/release")?.body).toEqual({ lease: "l_late" });
		expect(world.submitted).toEqual([]);
		expect(acked(asked, "l_late")).toBe(false);
	});

	test("doesn't stop the poll: the next one asks again", async ($, on) => {
		watch(on);
		const slow = stall();
		let polls = 0;
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": async () => {
				polls += 1;
				if (polls === 1) await slow.gate;
				return { marks: MARKS, sends: [] };
			},
		});
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		await clock.advance(3_000);
		expect(polls).toBeGreaterThanOrEqual(2);
		const ui = await $.ui.mount({ plugin: "contextpen", surface: "terminal", component: "AbovePrompt", props: BAND() });
		expect(await ui.find({ text: "2 marks" })).toBeDefined();
		await ui.unmount();
		slow.open();
		await clock.settle();
	});

	test("gives a tool an answer, and doesn't ask twice", async ($, on) => {
		watch(on);
		const slow = stall();
		const started: string[][] = [];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/command": async () => {
				await slow.gate;
				return { ok: true, board: "b_1", drew: "circled it" };
			},
		});
		on("process.run", (_$, e) => {
			started.push([...e.argv]);
			return ran(0);
		});
		const clock = await session($, on, "desktop");
		const drawing = $.tool.call({ tool: "mcp__contextpen__draw", kind: "circle", target: "e14" } as never);
		await clock.advance(35_000);
		expect(resultOf(await drawing)).toContain("running but the hub didn't answer in 35 s");
		expect(asked.filter((request) => request.path === "/api/command").length).toBe(1);
		expect(started).toEqual([]);
		slow.open();
		await clock.settle();
	});
});

describe("where the hub is", () => {
	test("CONTEXTPEN_PORT until the hub says, then the port it says", async ($, on) => {
		watch(on);
		const asked: Asked[] = [];
		on("http.fetch", (_$, e) => {
			asked.push({ path: new URL(e.url).pathname, body: {}, url: e.url, socketPath: e.init?.socketPath });
			if (e.init?.socketPath) return { deny: "connect ENOENT" };
			const path = new URL(e.url).pathname;
			const value = path === "/api/health" ? { ...HEALTH, version: "0.3.0", port: 4800 } : { marks: [], sends: [] };
			return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } };
		});
		const clock = await session($, on, "terminal", { CONTEXTPEN_PORT: "4799" });
		expect(asked.find((request) => !request.socketPath)?.url).toBe("http://127.0.0.1:4799/api/health");
		await clock.advance(1_000);
		expect(asked.at(-1)?.url).toBe("http://127.0.0.1:4800/api/inbox");
		const status = await contextpen($, "status");
		expect(status.text).toContain("is running on http://127.0.0.1:4800");
	});

	test("a hub it starts listens where it looks: CONTEXTPEN_URL, and the page port", async ($, on) => {
		watch(on);
		const runs: { argv: string[]; env: Record<string, string> }[] = [];
		on("http.fetch", () => ({ deny: "connect ECONNREFUSED" }));
		on("process.run", (_$, e) => {
			runs.push({ argv: [...e.argv], env: { ...(e.init?.env ?? {}) } });
			return ran(1, "node: command not found");
		});
		await session($, on, "terminal", { CONTEXTPEN_URL: "http://127.0.0.1:4799/", CONTEXTPEN_PAGE_PORT: "4798" });
		await $.tool.call({ tool: "mcp__contextpen__marks" } as never);
		expect(runs[0]?.argv).toContain("start");
		expect(runs[0]?.env).toMatchObject({ CONTEXTPEN_HOME: HOME, CONTEXTPEN_URL: "http://127.0.0.1:4799", CONTEXTPEN_PORT: "4799", CONTEXTPEN_PAGE_PORT: "4798" });
	});
});

describe("a hub of another version, found running as a session starts", () => {
	// Only an older hub makes way. Versions are read as numbers, part by part: 0.10.0 is newer than 0.9.3, a release
	// newer than its betas, beta.10 newer than beta.2; a hub that names no version is older than any copy that does.
	const CASES: readonly (readonly [hub: string, copy: string, isReplaced: boolean])[] = [
		["0.4.0", "0.3.0", false],
		["0.10.0", "0.9.3", false],
		["0.3.0", "0.3.0", false],
		["0.3.0", "0.3.0-beta.2", false],
		["0.2.9", "0.3.0", true],
		["0.9.3", "0.10.0", true],
		["0.3.0-beta.10", "0.3.0", true],
		["0.3.0-beta.2", "0.3.0-beta.10", true],
		["", "0.3.0", true],
		// A copy that can't read its own version replaces nothing.
		["0.2.9", "", false],
	];
	for (const [hub, copy, isReplaced] of CASES) {
		test(`${copy ? `a ${copy}` : "an unversioned"} copy ${isReplaced ? "replaces" : "keeps"} ${hub ? `a ${hub}` : "an unversioned"} hub`, async ($, on) => {
			watch(on);
			const runs: string[][] = [];
			fakeHub(on, { "/api/health": () => ({ ...HEALTH, version: hub }), "/api/inbox": () => ({ marks: [], sends: [] }) });
			on("process.run", (_$, e) => {
				runs.push([...e.argv]);
				return ran(0);
			});
			manifest(on, copy);
			await session($, on, "terminal");
			expect(runs.filter((argv) => argv.includes("start")).length).toBe(isReplaced ? 1 : 0);
		});
	}
});

describe("/contextpen", () => {
	test("lists what it opens, and says so for a word it doesn't know", async ($, on) => {
		watch(on);
		const hints: string[] = [];
		on("command.register", (_$, e) => {
			hints.push(e.argumentHint ?? "");
			return { value: { command: e.name } };
		});
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		await session($, on, "terminal");
		expect(hints).toEqual(["[canvas | demo | open <what> | home | status | start | forget <which>]"]);
		const help = await contextpen($, "");
		expect(help.text).toContain("/contextpen canvas");
		expect(help.text).toContain("/contextpen start");
		expect(help.text).toContain("/contextpen forget <which>");
		const unknown = await contextpen($, "fly");
		expect(unknown.text).toContain(`doesn't know "fly"`);
	});

	test("in a terminal, opens the demo in the browser, but not a second time", async ($, on) => {
		watch(on);
		const opened: string[][] = [];
		let pages = 0;
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/boards": () => ({ id: "b_demo", kind: "demo", title: "Rhythmery Dance Studio", open: "http://127.0.0.1:4710/demo?board=b_demo", pages }),
		});
		on("process.run", (_$, e) => {
			opened.push([...e.argv]);
			return ran(0);
		});
		await session($, on, "terminal");
		const result = await contextpen($, "demo");
		expect(result.text).toContain("in your browser: http://127.0.0.1:4710/demo?board=b_demo");
		expect(opened.filter((argv) => argv.includes("browse") && argv.includes("http://127.0.0.1:4710/demo?board=b_demo")).length).toBe(1);
		pages = 1;
		const again = await contextpen($, "demo");
		expect(again.text).toBe("Rhythmery Dance Studio is already open in your browser: http://127.0.0.1:4710/demo?board=b_demo");
		expect(opened.filter((argv) => argv.includes("browse")).length).toBe(1);
	});

	test("where there's a Browser pane, asks Claude to open the canvas there", async ($, on) => {
		const world = watch(on);
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		const clock = await session($, on, "desktop");
		const result = await contextpen($, "canvas plans/flow.excalidraw");
		expect(result.text).toContain("Asking Claude");
		// The command can't submit a prompt while it runs: the next poll does.
		await clock.advance(1_000);
		expect(world.submitted.map((one) => one.text)).toContain("Open a ContextPen canvas in plans/flow.excalidraw and show it to me.");
	});

	test("open with nothing after it says what it takes; an address or a path on its own is opened", async ($, on) => {
		const world = watch(on);
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		const clock = await session($, on, "desktop");
		expect((await contextpen($, "open")).text).toContain("Say what to open: /contextpen open <what>");
		expect(world.submitted).toEqual([]);
		expect((await contextpen($, "localhost:3000")).text).toBe("Asking Claude to open http://localhost:3000.");
		expect((await contextpen($, "site/index.html")).text).toBe("Asking Claude to open site/index.html.");
		// One ask a poll: a dev server's address gets its http://.
		await clock.advance(1_000);
		await clock.advance(1_000);
		expect(world.submitted.map((one) => one.text)).toEqual([
			"Open http://localhost:3000 with ContextPen and show it to me.",
			"Open site/index.html with ContextPen and show it to me.",
		]);
	});

	test("in a terminal, opens an address or a path given on its own, and a folder of the project's by name", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/boards": (body) => ({ id: "b_x", kind: "web", title: String(body.target), open: "http://127.0.0.1:4710/view?board=b_x", pages: 1 }),
		});
		on("fs.exists", (_$, e) => ({ value: e.path === "/projects/rhythmery/site" }));
		await session($, on, "terminal");
		for (const said of ["127.0.0.1:5173/pricing", "https://rhythmery.test", "~/Sites/demo.html", "site"]) await contextpen($, said);
		expect(asked.filter((request) => request.path === "/api/boards").map((request) => request.body.target)).toEqual([
			"http://127.0.0.1:5173/pricing",
			"https://rhythmery.test",
			"/tmp/Sites/demo.html",
			"site",
		]);
		// A word that's neither, nor a file of the project's, is still one it doesn't know.
		expect((await contextpen($, "fly")).text).toContain(`doesn't know "fly"`);
	});

	test("status says this version and where it keeps things, whether the hub runs or not", async ($, on) => {
		watch(on);
		let found: unknown = REFUSED;
		fakeHub(on, { "/api/health": () => found, "/api/inbox": () => ({ marks: [], sends: [] }) });
		manifest(on, "0.3.0");
		await session($, on, "terminal");
		const first = "ContextPen 0.3.0 keeps its boards in ~/contextpen-plugin-test.";
		expect((await contextpen($, "status")).text).toBe(`${first}\nThe hub isn't running: it starts when something opens, or now with /contextpen start.`);
		// Something answers on the hub's port and isn't the hub (a dev server, say): the hub can't start there, and
		// status says whose port it is.
		found = answer(404, "<h1>Not found</h1>");
		expect((await contextpen($, "status")).text).toBe(
			`${first}\nThe hub isn't running, and it can't start: another program answers on http://127.0.0.1:4710. Stop that program, or set CONTEXTPEN_PORT to another port.`
		);
		found = { ...HEALTH, version: "0.3.0", port: 4710, boards: 2 };
		expect((await contextpen($, "status")).text).toBe(`${first}\nThe hub is running on http://127.0.0.1:4710 with 2 boards, its pages on port 4711.`);
		// A hub that isn't this copy's says so: its version, which way it differs, and where it keeps its boards.
		found = { ...HEALTH, version: "0.4.0", home: "/tmp/elsewhere", port: 4710, boards: 1 };
		expect((await contextpen($, "status")).text).toBe(
			`${first}\nThe hub is running on http://127.0.0.1:4710 with 1 board, its pages on port 4711, keeping its boards in ~/elsewhere; it's version 0.4.0, newer than this copy, so it stays.`
		);
		// Read as numbers: 0.10.0 is newer than 0.3.0, though it sorts before it as words.
		found = { ...HEALTH, version: "0.10.0", port: 4710, boards: 1 };
		expect((await contextpen($, "status")).text).toContain("; it's version 0.10.0, newer than this copy, so it stays.");
		found = { ...HEALTH, version: "0.2.9", port: 4710, boards: 1 };
		expect((await contextpen($, "status")).text).toContain("; it's version 0.2.9, older than this copy: /contextpen start replaces it.");
		// The same version written another way is the same version.
		found = { ...HEALTH, version: "v0.3.0", port: 4710, boards: 1 };
		expect((await contextpen($, "status")).text).toBe(`${first}\nThe hub is running on http://127.0.0.1:4710 with 1 board, its pages on port 4711.`);
	});

	test("start starts the hub, says when it was running already, and when it put this version's in place", async ($, on) => {
		watch(on);
		let found: unknown = answer(502, "");
		/** What the command line leaves running: this version's hub, or an older one that didn't stop when asked. */
		let after: unknown = { ...HEALTH, version: "0.3.0", port: 4710, boards: 0 };
		const runs: string[][] = [];
		fakeHub(on, { "/api/health": () => found, "/api/inbox": () => ({ marks: [], sends: [] }) });
		on("process.run", (_$, e) => {
			runs.push([...e.argv]);
			found = after;
			return ran(0);
		});
		manifest(on, "0.3.0");
		await session($, on, "terminal");
		const starts = () => runs.filter((argv) => argv.includes("start")).length;
		const started = await contextpen($, "start");
		expect(starts()).toBe(1);
		expect(started.text).toBe(
			"ContextPen 0.3.0 keeps its boards in ~/contextpen-plugin-test.\nStarted the hub: it's running on http://127.0.0.1:4710 with no boards, its pages on port 4711."
		);
		// This version's hub, running, is left as it is: the command line isn't run for it.
		expect((await contextpen($, "start")).text).toContain("\nThe hub was already running on http://127.0.0.1:4710");
		expect(starts()).toBe(1);
		found = { ...HEALTH, version: "0.2.9", port: 4710 };
		expect((await contextpen($, "start")).text).toContain("\nReplaced the 0.2.9 hub with this version's: it's running on http://127.0.0.1:4710");
		expect(starts()).toBe(2);
		// A newer hub, another session's, stays: this older copy never puts its own in its place.
		found = { ...HEALTH, version: "0.4.0", port: 4710, boards: 3 };
		expect((await contextpen($, "start")).text).toBe(
			"ContextPen 0.3.0 keeps its boards in ~/contextpen-plugin-test.\nThe hub was already running on http://127.0.0.1:4710 with 3 boards, its pages on port 4711; it's version 0.4.0, newer than this copy, so it stays."
		);
		expect(starts()).toBe(2);
		// An older hub that didn't stop when asked isn't said to be replaced.
		found = { ...HEALTH, version: "0.2.9", port: 4710 };
		after = found;
		expect((await contextpen($, "start")).text).toBe("The ContextPen hub couldn't start: the 0.2.9 hub didn't stop for this version's.");
		expect(starts()).toBe(3);
	});

	test("forget forgets one board, the project's or every board, as the command line does, and says which", async ($, on) => {
		watch(on);
		const titles = ["Pricing", "Hero", "Plans", "Flow", "Logo", "Nav", "Footer", "Map", "Team", "Blog"];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/forget": (body) =>
				body.all === true
					? { forgotten: titles.length, boards: titles.map((title, index) => ({ id: `b_${index}`, title })) }
					: body.board === "b_gone"
						? { forgotten: 0, boards: [] }
						: { forgotten: 1, boards: [{ id: "b_1", title: "Rhythmery Dance Studio" }] },
		});
		await session($, on, "terminal");
		expect((await contextpen($, "forget")).text).toContain("Say what to forget: /contextpen forget --board <id>, --project");
		const one = await contextpen($, "forget --board b_1");
		expect(one.text).toBe("Forgot 1 board: Rhythmery Dance Studio.");
		// Claude hears of it too, so it doesn't draw on a board that's gone.
		expect(one.context?.[0]).toContain("(b_1)");
		await contextpen($, "forget --project");
		const all = await contextpen($, "forget --all");
		expect(all.text).toBe("Forgot 10 boards: Pricing, Hero, Plans, Flow, Logo, Nav, Footer, Map, and 2 more.");
		expect((await contextpen($, "forget b_gone")).text).toBe("Nothing to forget.");
		expect(asked.filter((request) => request.path === "/api/forget").map((request) => request.body)).toEqual([
			{ board: "b_1" },
			{ cwd: "/projects/rhythmery" },
			{ all: true },
			{ board: "b_gone" },
		]);
	});

	test("a hub that stops answering mid-command is said, not lost", async ($, on) => {
		watch(on);
		on("http.fetch", (_$, e) => {
			const path = new URL(e.url).pathname;
			if (path === "/api/forget") return { deny: "socket hang up" };
			const value = path === "/api/health" ? HEALTH : { marks: [], sends: [] };
			return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } };
		});
		await session($, on, "terminal");
		expect((await contextpen($, "forget --all")).text).toBe("ContextPen couldn't do that: socket hang up.");
	});
});

describe("the poll", () => {
	test("tells the hub which session it is, the same on every poll", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		on("session.id", () => ({ value: "s_rhythmery1" }));
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		await clock.advance(1_000);
		expect(asked.filter((request) => request.path === "/api/inbox").map((request) => request.body.session)).toEqual(["s_rhythmery1", "s_rhythmery1"]);
	});

	test("makes up an id where the engine doesn't say the session's, and keeps it", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		const clock = await session($, on, "terminal");
		await clock.advance(1_000);
		await clock.advance(1_000);
		const ids = asked.filter((request) => request.path === "/api/inbox").map((request) => request.body.session);
		expect(ids.length).toBe(2);
		expect(String(ids[0]).length).toBeGreaterThan(8);
		expect(ids[1]).toBe(ids[0]);
	});
});

describe("Claude's tools", () => {
	test("open with another cut asks the hub for both, and says the second plays beside the first", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/boards": () => ({
				id: "b_new",
				kind: "media",
				title: "v3.mp4",
				open: "http://127.0.0.1:4710/view?board=b_new&compare=b_old",
				compare: { id: "b_old", title: "v2.mp4" },
			}),
		});
		await session($, on, "desktop");
		const done = await $.tool.call({ tool: "mcp__contextpen__open", target: "edit/v3.mp4", compare: "edit/v2.mp4" } as never);
		expect(asked.find((request) => request.path === "/api/boards")?.body).toMatchObject({ target: "edit/v3.mp4", compare: "edit/v2.mp4" });
		expect(resultOf(done)).toContain("With v2.mp4 (board b_old) playing in step beside it, to compare.");
	});

	test("open of a board a page already shows says so, and opens no other tab", async ($, on) => {
		watch(on);
		const opened: string[][] = [];
		let board: Record<string, unknown> = { id: "b_site", kind: "web", title: "Rhythmery", open: "http://127.0.0.1:4710/view?board=b_site", pages: 1 };
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }), "/api/boards": () => board });
		on("process.run", (_$, e) => {
			opened.push([...e.argv]);
			return ran(0);
		});
		await session($, on, "terminal");
		const web = await $.tool.call({ tool: "mcp__contextpen__open", target: "https://rhythmery.test" } as never);
		expect(resultOf(web)).toContain("It's already open in the person's browser: http://127.0.0.1:4710/view?board=b_site");
		board = { id: "b_page", kind: "page", title: "Pricing", open: "http://127.0.0.1:4711/pricing.html?board=b_page", pages: 2 };
		const page = await $.tool.call({ tool: "mcp__contextpen__open", target: "pricing.html" } as never);
		expect(resultOf(page)).toContain("It's already open in the person's browser and reloaded with your change: http://127.0.0.1:4711/pricing.html?board=b_page");
		expect(opened.filter((argv) => argv.includes("browse"))).toEqual([]);
	});

	test("open of a dev server that isn't running yet says so: its page loads once it answers", async ($, on) => {
		watch(on);
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/boards": () => ({ id: "b_dev", kind: "web", title: "localhost:3000", page: "http://localhost:3000/", open: "http://127.0.0.1:4711/", reachable: false }),
		});
		await session($, on, "desktop");
		const done = await $.tool.call({ tool: "mcp__contextpen__open", target: "http://localhost:3000" } as never);
		expect(resultOf(done)).toBe(
			"Board b_dev (web): localhost:3000\nShow the person: http://127.0.0.1:4711/\nNothing answers on localhost:3000 yet: start the dev server, and the page loads by itself once it does."
		);
	});

	test("outline, canvas and say say what went wrong when the hub refuses", async ($, on) => {
		watch(on);
		const answers: unknown[] = [];
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/command": () => answers.shift() ?? answer(404, { error: "No board b_gone" }),
		});
		await session($, on, "desktop");
		const outline = await $.tool.call({ tool: "mcp__contextpen__outline", board: "b_gone" } as never);
		expect(resultOf(outline)).toBe("Couldn't read the page: No board b_gone");
		const canvas = await $.tool.call({ tool: "mcp__contextpen__canvas", board: "b_gone", remove: ["r3"] } as never);
		expect(resultOf(canvas)).toBe("Couldn't change the canvas: No board b_gone");
		const say = await $.tool.call({ tool: "mcp__contextpen__say", board: "b_gone", text: "Here" } as never);
		expect(resultOf(say)).toBe("Couldn't say it: No board b_gone");

		// Nothing done is a failure; some of it done says it isn't all.
		answers.push(answer(409, { ok: false, board: "b_cv", text: "Nothing changed.\nProblems: no r3 to change", error: "no r3 to change" }));
		const none = await $.tool.call({ tool: "mcp__contextpen__canvas", change: [{ id: "r3", text: "Plan" }] } as never);
		expect(resultOf(none)).toBe("Couldn't change the canvas: no r3 to change");
		answers.push({ ok: true, board: "b_cv", text: "Added r1 (box)\nProblems: can't join r1 → r9: no r9" });
		const some = await $.tool.call({ tool: "mcp__contextpen__canvas", add: [{ shape: "box", id: "r1" }, { from: "r1", to: "r9" }] } as never);
		expect(resultOf(some)).toBe("[board b_cv]\nCouldn't do all of it: Added r1 (box)\nProblems: can't join r1 → r9: no r9");
		answers.push({ ok: true, board: "b_cv", text: "Added r1 (box)" });
		const all = await $.tool.call({ tool: "mcp__contextpen__canvas", add: [{ shape: "box", id: "r1" }] } as never);
		expect(resultOf(all)).toBe("[board b_cv]\nAdded r1 (box)");
	});

	test("marks says it's for seeing what's new, and clear says plainly whose marks each who means", async ($, on) => {
		watch(on);
		const tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] = [];
		on("tool.register", (_$, e) => {
			tools.push(e);
			return { value: { tool: `mcp__contextpen__${e.name}` } };
		});
		fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }) });
		await session($, on, "desktop");
		const marks = tools.find((tool) => tool.name === "marks");
		expect(marks?.description).toContain("call this to see whether new ones are waiting");
		expect(marks?.description).toContain("all: true looks again at every mark on the boards, ones that already reached you");
		const clear = tools.find((tool) => tool.name === "clear");
		const who = (clear?.inputSchema.properties as Record<string, { enum?: string[]; description?: string }> | undefined)?.who;
		expect(who?.enum).toEqual(["claude", "person", "all"]);
		expect(who?.description).toContain("person, the person's marks (only when they ask)");
		expect(clear?.description).not.toContain("mine");
	});

	test("clear says what it resolved or rubbed out, a canvas's ink too, and why it left a number alone", async ($, on) => {
		watch(on);
		const answers: unknown[] = [];
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/clear": () => answers.shift() ?? { cleared: 0, marks: [] },
		});
		await session($, on, "desktop");
		const clear = async (args: Record<string, unknown>, out?: unknown) => {
			if (out !== undefined) answers.push(out);
			return resultOf(await $.tool.call({ tool: "mcp__contextpen__clear", ...args } as never));
		};
		const LATER = "hasn't reached you yet: it goes with their next message";
		// Resolved, one that hasn't reached Claude, and one that's no mark of the person's.
		expect(
			await clear(
				{ marks: "12 13 14", answer: "Matched the nav button" },
				{ resolved: 1, cleared: 0, marks: [{ n: 12, reading: 'boxed the button "Book"' }], skipped: [{ n: 13, why: LATER }] }
			)
		).toBe(`Resolved 1: #12 boxed the button "Book"\n#13: ${LATER}\n#14: no mark of the person's to resolve`);
		// Claude's ink, off its marks and off a canvas.
		expect(await clear({ who: "claude" }, { cleared: 1, marks: [{ n: 4, reading: "circled the logo" }], ink: 3 })).toBe(
			"Cleared 1: #4 circled the logo\nCleared your ink from the canvas (3)"
		);
		expect(await clear({ who: "claude" }, { cleared: 0, marks: [], ink: 2 })).toBe("Cleared your ink from the canvas (2)");
		// Nothing done and nothing left alone, and only then.
		expect(await clear({ who: "all" }, { cleared: 0, marks: [], ink: 0 })).toBe("Nothing to clear.");
		expect(await clear({ marks: "13" }, { cleared: 0, marks: [], skipped: [{ n: 13, why: LATER }] })).toBe(`#13: ${LATER}`);
		expect(await clear({ marks: "7" }, { cleared: 0, marks: [], skipped: [] })).toBe("#7: no such mark to clear");
		// A hub from before doesn't say what it left alone, so neither does this.
		expect(await clear({ marks: "9" }, { cleared: 0, marks: [] })).toBe("#9: not cleared: there's no such mark, or it hasn't reached you yet");
		expect(await clear({ marks: "9" }, answer(400, { error: "No board b_gone" }))).toBe("Couldn't clear: No board b_gone");
		// person, and mine as it was called, are the person's marks.
		await clear({ who: "person" });
		await clear({ who: "mine" });
		expect(
			asked
				.filter((request) => request.path === "/api/clear")
				.slice(-2)
				.map((request) => request.body.who)
		).toEqual(["person", "person"]);
		expect(await clear({})).toBe("Say what to clear: marks by number (marks: '2 3'), or who: claude, person or all.");
		expect(await clear({ who: "me" })).toBe(`Clear marks by number (marks: '2 3'), or who: claude, person or all; not "me".`);
	});

	test("draw says when its ink is out of the person's sight, and which of several places it marked", async ($, on) => {
		watch(on);
		const answers: unknown[] = [];
		fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/command": () => answers.shift() ?? answer(409, { ok: false, error: "No answer." }),
		});
		await session($, on, "desktop");
		const draw = async () => resultOf(await $.tool.call({ tool: "mcp__contextpen__draw", kind: "circle", target: "Plans" } as never));
		answers.push({ ok: true, board: "b_1", drew: 'circled the heading "Plans"', mark: { n: 3 } });
		expect(await draw()).toBe('Drew on board b_1: circled the heading "Plans" (mark #3)');
		const places = '3 places say "Plans"; circled the heading in the header [e7]. Others: the nav link [e2]. To mark another, name it by its id from the outline.';
		answers.push({ ok: true, board: "b_1", drew: 'circled the heading "Plans"', mark: { n: 4 }, offscreen: true, note: places });
		expect(await draw()).toBe(`Drew on board b_1: circled the heading "Plans" (mark #4) (drawn, but it's out of sight in their view)\n${places}`);
	});

	test("clear with an answer resolves the marks, and says so", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/clear": () => ({ resolved: 1, cleared: 0, marks: [{ id: "m_two00002", n: 2, reading: 'circled the words "$89.00/month"' }] }),
		});
		await session($, on, "desktop");
		const done = await $.tool.call({ tool: "mcp__contextpen__clear", marks: "2", answer: "Lowered it to $79" } as never);
		expect(resultOf(done)).toBe('Resolved 1: #2 circled the words "$89.00/month"');
		expect(asked.find((request) => request.path === "/api/clear")?.body).toMatchObject({ marks: [2], answer: "Lowered it to $79" });
	});

	test("record asks the page for its motion from the start, and gives it in words; a recording's id reads one kept", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, {
			"/api/health": () => HEALTH,
			"/api/inbox": () => ({ marks: [], sends: [] }),
			"/api/command": () => ({ ok: true, board: "b_1", recording: "r_abc12345", text: 'Recording of "Hero" …\n- 0.26–0.96 s · the link "Book" — CSS animation "pop": 700 ms' }),
			"/api/recordings/r_abc12345": () => 'Recording of "Hero" (whole)',
		});
		await session($, on, "desktop");
		const done = await $.tool.call({ tool: "mcp__contextpen__record", reload: true, seconds: 2 } as never);
		expect(asked.find((request) => request.path === "/api/command")?.body).toMatchObject({ cwd: "/projects/rhythmery", cmd: { type: "record", reload: true, seconds: 2 } });
		expect(resultOf(done)).toBe('[board b_1 · recording r_abc12345]\nRecording of "Hero" …\n- 0.26–0.96 s · the link "Book" — CSS animation "pop": 700 ms');
		const read = await $.tool.call({ tool: "mcp__contextpen__record", recording: "r_abc12345" } as never);
		expect(resultOf(read)).toBe('[recording r_abc12345]\nRecording of "Hero" (whole)');
		// Checks and the recording to compare with go to the hub as they are; "none" compares with nothing.
		const checks = [{ on: ".cta", maxOvershoot: "5%" }];
		await $.tool.call({ tool: "mcp__contextpen__record", checks, compare: "none" } as never);
		expect(asked.filter((request) => request.path === "/api/command").at(-1)?.body).toMatchObject({ cmd: { type: "record", reload: false, checks, compare: false } });
	});

	test("with no hub that can start, a tool answers why instead of failing", async ($, on) => {
		watch(on);
		on("http.fetch", () => ({ deny: "connect ECONNREFUSED 127.0.0.1:4710" }));
		on("process.run", () => ran(1, "node: command not found"));
		await session($, on, "terminal");
		const done = await $.tool.call({ tool: "mcp__contextpen__marks" } as never);
		expect(resultOf(done)).toContain("couldn't start: node: command not found");
	});

	test("a start that didn't run or didn't finish says Node.js is needed only when node itself doesn't run", async ($, on) => {
		watch(on);
		on("http.fetch", () => ({ deny: "connect ECONNREFUSED 127.0.0.1:4710" }));
		let hasNode = true;
		const ranFor: string[] = [];
		on("process.run", (_$, e) => {
			ranFor.push(e.argv.slice(1).join(" "));
			if (e.argv[1] === "--version") return hasNode ? ran(0) : { deny: "spawn node ENOENT" };
			return { deny: hasNode ? "still running after 20000 ms" : "spawn node ENOENT" };
		});
		await session($, on, "terminal");
		// The start ran out of time with a working node: that isn't for want of Node.js, and isn't said to be.
		const slow = resultOf(await $.tool.call({ tool: "mcp__contextpen__marks" } as never));
		expect(slow).toContain("couldn't start: its start command didn't finish (");
		expect(slow).toContain("still running after 20000 ms");
		expect(slow).not.toContain("Node.js");
		expect(ranFor.at(-1)).toBe("--version");
		// No node to run at all: that is.
		hasNode = false;
		const missing = resultOf(await $.tool.call({ tool: "mcp__contextpen__marks" } as never));
		expect(missing).toContain("couldn't start: Node.js 20 or later is needed on the PATH (");
		expect(missing).toContain("ENOENT");
	});

	test("a tool runs only once its call is allowed: one the permission check refuses asks nothing of the hub", async ($, on) => {
		watch(on);
		const asked = fakeHub(on, { "/api/health": () => HEALTH, "/api/inbox": () => ({ marks: [], sends: [] }), "/api/command": () => ({ ok: true, result: { id: "m_drawn" } }) });
		on("tool.check", { tool: "mcp__contextpen__draw" }, () => ({ decision: "deny", reason: "Not on this page." }));
		await session($, on, "desktop");
		const refused = await $.tool.call({ tool: "mcp__contextpen__draw", kind: "circle", target: "Plans" } as never).catch((error: unknown) => ({ deny: String((error as Error)?.message ?? error) }));
		expect(JSON.stringify(refused)).toContain("Not on this page.");
		expect(asked.filter((request) => request.path === "/api/command").length).toBe(0);
	});
});
