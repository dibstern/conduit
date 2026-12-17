// @vitest-environment jsdom
// The client's processing phase follows the session's shell row (ni8.35):
// the row's foreground activity is the server signal for "a turn is running",
// so a working row starts the turn and the row leaving working ends it, in
// every tab. Its status alone does not.
import { type Effect, ManagedRuntime } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getOrCreateSessionSlot,
	getSessionPhase,
	sessionActivity,
	sessionMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import { applyInputDraft } from "../../../src/lib/frontend/stores/input-draft.js";
import { permissionsState } from "../../../src/lib/frontend/stores/permissions.svelte.js";
import {
	replaceRoute,
	routerState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import { selection } from "../../../src/lib/frontend/stores/selection.svelte.js";
import {
	applyFamilyChange,
	clearSessionState,
	resetSessionFamily,
} from "../../../src/lib/frontend/stores/session.svelte.js";
import { viewTranscript } from "../../../src/lib/frontend/stores/transcript.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import { usageState } from "../../../src/lib/frontend/stores/usage.svelte.js";
import { _resetRateLimit } from "../../../src/lib/frontend/stores/ws-send.svelte.js";
import {
	openSessionForSetup,
	WORKING_ACTIVITY,
} from "../../../src/lib/frontend/stories/session-setup.js";
import {
	makeWsRpcClientsLayer,
	type WsRpcClients,
} from "../../../src/lib/frontend/transport/shared-client.js";
import type { SessionInfo } from "../../../src/lib/frontend/types.js";
import { makeRpcWire } from "../../helpers/rpc-wire.js";
import type { StubTable } from "../../helpers/stub-ws-rpc.js";
import {
	applyFamilyFeedChange,
	applySessionChange,
} from "./session-fixtures.js";

let runtime: ManagedRuntime.ManagedRuntime<WsRpcClients, never>;
vi.mock("../../../src/lib/frontend/transport/runtime.js", () => ({
	getRuntime: () => Promise.resolve(runtime),
	runTransportEffect: <A, E>(effect: Effect.Effect<A, E, WsRpcClients>) =>
		runtime.runPromise(effect),
}));

/** A busy or retrying row is working, as the server reports it. */
const row = (status: SessionInfo["status"]): SessionInfo => ({
	projectSlug: "project-a",
	accountId: null,
	id: "s",
	title: "s",
	status,
	...(status === "idle" ? {} : { activity: WORKING_ACTIVITY }),
});
const upsert = (status: SessionInfo["status"]) =>
	applySessionChange({ _tag: "upsert", item: row(status) });
const snapshot = (status: SessionInfo["status"]) =>
	applySessionChange({ _tag: "snapshot", rows: [row(status)] });
const activity = () => {
	const slot = sessionActivity.get("s");
	if (!slot) throw new Error("no slot");
	return slot;
};

beforeEach(() => {
	clearSessionState();
	sessionActivity.clear();
	openSessionForSetup("s", "project-a");
});

it("a working row starts the turn and the row going idle ends it once", () => {
	snapshot("idle");
	getOrCreateSessionSlot("s");
	upsert("busy");
	expect(getSessionPhase("s")).toBe("processing");
	activity().currentMessageId = "m1";
	expect(activity().endedGeneration).not.toBe(activity().turnGeneration);

	upsert("idle");

	expect(getSessionPhase("s")).toBe("idle");
	expect(activity().endedGeneration).toBe(activity().turnGeneration);
	expect(activity().currentMessageId).toBeNull();
	// An interrupted subagent may become idle without a new turn-end version.
	applySessionChange({
		_tag: "upsert",
		item: { ...row("idle"), lastTurnEndVersion: 2 },
	});
	applySessionChange({
		_tag: "upsert",
		item: { ...row("busy"), lastTurnEndVersion: 2 },
	});
	applySessionChange({
		_tag: "upsert",
		item: { ...row("idle"), lastTurnEndVersion: 2 },
	});
	expect(getSessionPhase("s")).toBe("idle");
	expect(activity().endedGeneration).toBe(activity().turnGeneration);
});

it("a busy status without working activity does not start the turn", () => {
	snapshot("idle");
	const { activity: slot } = getOrCreateSessionSlot("s");
	const generation = slot.turnGeneration;
	applySessionChange({
		_tag: "upsert",
		item: { ...row("idle"), status: "busy" },
	});
	expect(getSessionPhase("s")).toBe("idle");
	expect(slot.turnGeneration).toBe(generation);
});

it("a retrying row keeps the turn running", () => {
	snapshot("busy");
	getOrCreateSessionSlot("s");
	upsert("retry");
	expect(getSessionPhase("s")).toBe("processing");
});

it("a repeated working row does not open a second turn", () => {
	snapshot("idle");
	const { activity: slot } = getOrCreateSessionSlot("s");
	upsert("busy");
	const generation = slot.turnGeneration;

	upsert("busy");

	expect(getSessionPhase("s")).toBe("processing");
	expect(slot.turnGeneration).toBe(generation);
	expect(slot.endedGeneration).not.toBe(generation);
});

it("a slot opened on a working session starts processing", () => {
	snapshot("busy");
	const { activity: slot } = getOrCreateSessionSlot("s");
	expect(getSessionPhase("s")).toBe("processing");
	expect(slot.endedGeneration).not.toBe(slot.turnGeneration);
});

it("a snapshot aligns the phase in both directions", () => {
	snapshot("idle");
	const { activity: slot } = getOrCreateSessionSlot("s");
	snapshot("busy");
	expect(getSessionPhase("s")).toBe("processing");
	expect(slot.endedGeneration).not.toBe(slot.turnGeneration);
	snapshot("idle");
	expect(getSessionPhase("s")).toBe("idle");
	expect(slot.endedGeneration).toBe(slot.turnGeneration);
});

it("a child session, which has no shell row, starts from its family row", () => {
	const { activity: slot } = getOrCreateSessionSlot("child");
	applyFamilyChange({
		_tag: "snapshot",
		sequence: 1,
		rows: [
			{
				projectSlug: "project-a",
				accountId: null,
				id: "root",
				title: "Root",
				status: "busy",
				activity: WORKING_ACTIVITY,
			},
			{
				projectSlug: "project-a",
				accountId: null,
				id: "child",
				title: "Child",
				status: "busy",
				activity: WORKING_ACTIVITY,
				parentID: "root",
			},
		],
	});
	expect(getSessionPhase("child")).toBe("processing");
	expect(slot.endedGeneration).not.toBe(slot.turnGeneration);
});

it("a row end leaves an unfinished assistant as the server sent it", () => {
	snapshot("idle");
	const { messages } = getOrCreateSessionSlot("s");
	messages.messages = [
		{
			type: "assistant",
			uuid: "a",
			rawText: "Answer",
			html: "Answer",
			finalized: false,
		},
	];
	const sent = messages.messages;
	applySessionChange({
		_tag: "upsert",
		item: {
			...row("idle"),
			lastTurnEndVersion: 2,
			lastTurnEndInputId: "input",
		},
	});
	expect(messages.messages).toBe(sent);
});

// Failure modes at the browser RPC wire: incorrect handoff guesses, replies
// racing row ends/reconnects, missed turn starts, holds, steers and family rows.
describe("turn control sends over the browser RPC wire", () => {
	let control: typeof import("../../../src/lib/frontend/stores/turn.svelte.js");
	let reply: (
		value:
			| { ok: true; sessionId: string; handedOff: boolean }
			| { ok: false; reason: "model_differs" },
	) => void;
	let reject: (error: Error) => void;
	let inputId: string;
	let wire: ReturnType<typeof makeRpcWire>;
	const request = () =>
		control.send({ sessionId: "s", text: "Hello", delivery: "queue" });
	const serve = (table: StubTable = {}) => {
		wire = makeRpcWire({
			"input.submit": (input) => {
				inputId = input.inputId;
				return new Promise((resolve, fail) => {
					reply = resolve;
					reject = fail;
				});
			},
			...table,
		});
		runtime = ManagedRuntime.make(makeWsRpcClientsLayer(wire.connect));
	};
	const received = () => vi.waitFor(() => expect(inputId).toBeTruthy());
	const end = (id = inputId, version = 2) =>
		applySessionChange({
			_tag: "upsert",
			item: {
				...row("idle"),
				lastTurnEndVersion: version,
				lastTurnEndInputId: id,
			},
		});
	beforeEach(async () => {
		control = await import("../../../src/lib/frontend/stores/turn.svelte.js");
		replaceRoute("/s/s");
		sessionMessages.clear();
		permissionsState.pendingPermissions = [];
		permissionsState.pendingQuestions = [];
		usageState.readings = [];
		uiState.toasts = [];
		_resetRateLimit();
		inputId = "";
		snapshot("idle");
		getOrCreateSessionSlot("s");
		serve();
	});
	afterEach(async () => {
		viewTranscript("project-a", null);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await runtime?.dispose();
		for (const id of ["s", "side", "created", "redirected", "other"]) {
			control.deleteTurn(id);
			applySessionChange({ _tag: "remove", id });
		}
		clearSessionState();
		sessionMessages.clear();
		vi.unstubAllGlobals();
	});

	it("a late redirect places its destination without moving the newly opened session", async () => {
		const sent = request();
		await received();
		applySessionChange({
			_tag: "upsert",
			item: { ...row("idle"), id: "other", projectSlug: "project-b" },
		});
		selection.open("other");
		reply({ ok: true, sessionId: "redirected", handedOff: true });
		await expect(sent).resolves.toEqual({ kind: "started" });

		expect(routerState.path).toBe("/s/other");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-b",
			sessionId: "other",
		});
		selection.open("redirected");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-a",
			sessionId: "redirected",
		});
	});

	it("a redirect follows while the original scope is still shown", async () => {
		const sent = request();
		await received();
		reply({ ok: true, sessionId: "redirected", handedOff: true });
		await expect(sent).resolves.toEqual({ kind: "started" });
		expect(routerState.path).toBe("/s/redirected");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-a",
			sessionId: "redirected",
		});
	});

	it("a draft launch completing after a project change places its session without navigating", async () => {
		await runtime.dispose();
		let created!: (reply: { projectSlug: string; sessionId: string }) => void;
		serve({
			CreateSession: () =>
				new Promise((resolve) => {
					created = resolve;
				}),
		});
		openSessionForSetup(null);
		replaceRoute("/new?project=project-a");
		const sent = control.send({
			draft: {
				projectSlug: "project-a",
				originId: "browser",
				draftId: "late-draft",
				permissionMode: "ask",
				worktreePath: "/tmp/worktree",
			},
			text: "Hello",
			delivery: "queue",
		});
		await vi.waitFor(() => expect(created).toBeTypeOf("function"));
		selection.openDraft("project-b");
		created({ projectSlug: "project-a", sessionId: "created" });
		await expect(sent).resolves.toEqual({ kind: "started" });
		// The launch admitted the first message, so nothing is submitted after it.
		expect(
			wire.requests.filter((request) => request.tag === "input.submit"),
		).toHaveLength(0);
		expect(selection.shown).toEqual({
			kind: "draft",
			project: "project-b",
			draftId: expect.any(String),
		});
		selection.open("created");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-a",
			sessionId: "created",
		});
	});

	it.each([
		false,
		true,
	])("a side-thread start follows only the captured parent scope and records no intent: left=%s", async (left) => {
		await runtime.dispose();
		let started!: (reply: { sessionId: string }) => void;
		serve({
			StartSideThread: () =>
				new Promise((resolve) => {
					started = resolve;
				}),
		});
		const sent = control.send({
			sideThread: { sessionId: "s", title: "Side" },
			text: "Ask on the side",
			delivery: "queue",
		});
		await vi.waitFor(() => expect(started).toBeTypeOf("function"));
		expect(control.turn().working).toBe(false);
		expect(
			wire.requests.filter((request) => request.tag === "input.submit"),
		).toHaveLength(0);
		if (left) selection.openDraft("project-b");
		started({ sessionId: "side" });
		await expect(sent).resolves.toEqual({ kind: "started" });
		expect(selection.shown).toEqual(
			left
				? { kind: "draft", project: "project-b", draftId: expect.any(String) }
				: { kind: "placed", project: "project-a", sessionId: "side" },
		);
		selection.open("side");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-a",
			sessionId: "side",
		});
		getOrCreateSessionSlot("side");
		expect(control.turn().working).toBe(false);
		applyFamilyFeedChange({
			_tag: "upsert",
			item: { ...row("busy"), id: "side", parentID: "s", sideThread: true },
		});
		expect(control.turn().working).toBe(true);
		applyFamilyFeedChange({
			_tag: "upsert",
			item: { ...row("idle"), id: "side", parentID: "s", sideThread: true },
		});
		expect(control.turn().working).toBe(false);
	});

	it("stop after the turn ended raises no error and working stays off", async () => {
		const cancel = vi.fn(() => ({ ok: true as const }));
		serve({ CancelSession: cancel });
		const sent = request();
		await received();
		reply({ ok: true, sessionId: "s", handedOff: true });
		await sent;
		end();
		expect(control.turn().working).toBe(false);
		await control.stop("s");
		expect(control.turn().working).toBe(false);
		expect(cancel).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "s",
				commandId: expect.any(String),
			}),
		);
		expect(uiState.toasts).toEqual([]);
	});

	it("hides Stop between the stopped reply's end and its retained steer's placement without releasing admission", async () => {
		serve({ CancelSession: () => ({ ok: true as const }) });
		upsert("busy");
		const { messages } = getOrCreateSessionSlot("s");
		// Ordinary first-send reservation still exposes Stop before placement.
		expect(control.turn().working).toBe(true);
		messages.transcript = {
			pages: new Map(),
			previews: new Map(),
			rows: [
				{
					id: "a",
					role: "user",
					turnTiming: { startedAt: 1, waits: [] },
				},
			],
			pending: [
				{
					inputId: "b",
					state: "steering",
					admittedAt: 2,
					request: { text: "correction" },
				},
			],
			hwm: 1,
			hasMore: false,
			status: { _tag: "live" },
			project: "project-a",
			waiting: new Map(),
			partOrder: new Map(),
		};
		expect(control.turn().working).toBe(true);
		await control.stop("s");
		messages.transcript = {
			...messages.transcript,
			rows: [
				{
					id: "a",
					role: "user",
					turnTiming: { startedAt: 1, endedAt: 3, waits: [] },
				},
			],
		};
		applySessionChange({
			_tag: "upsert",
			item: {
				...row("busy"),
				canStop: false,
				lastTurnEndInputId: "a",
				lastTurnEndVersion: 2,
			},
		});
		expect(control.turn().working).toBe(false);
		expect(getSessionPhase("s")).toBe("processing");
		expect(messages.transcript.pending).toMatchObject([
			{ inputId: "b", state: "steering" },
		]);
		// An indeterminate delivery remains a Stop target after the reply ended.
		applySessionChange({
			_tag: "upsert",
			item: { ...row("busy"), canStop: true },
		});
		expect(control.turn().working).toBe(true);
		// Placement, not an invented intake fact, makes the next input stoppable.
		messages.transcript = {
			...messages.transcript,
			rows: [
				...messages.transcript.rows,
				{
					id: "b",
					role: "user",
					turnTiming: { startedAt: 4, waits: [] },
				},
			],
			pending: [],
		};
		expect(control.turn().working).toBe(true);
	});

	it("stop leaves a server-reported busy turn working until its idle row", async () => {
		const cancel = vi.fn(() => ({ ok: true as const }));
		serve({ CancelSession: cancel });
		upsert("busy");
		expect(control.turn().working).toBe(true);
		const stopped = control.stop("s");
		expect(control.turn().working).toBe(true);
		await stopped;
		expect(cancel).toHaveBeenCalledOnce();
		expect(control.turn().working).toBe(true);
		upsert("idle");
		expect(control.turn().working).toBe(false);
	});

	it("a queued reply displays the queued input without working", async () => {
		const sent = request();
		await received();
		const { messages } = getOrCreateSessionSlot("s");
		messages.transcript = {
			rows: [],
			pages: new Map(),
			previews: new Map(),
			hwm: null,
			hasMore: false,
			project: "project-a",
			status: { _tag: "live" },
			pending: [
				{
					inputId,
					request: { text: "Hello", images: [] },
					state: "queued",
					admittedAt: 1,
				},
			],
			waiting: new Map(),
			partOrder: new Map(),
		};
		reply({ ok: true, sessionId: "s", handedOff: false });
		await expect(sent).resolves.toEqual({ kind: "waiting" });
		expect(control.turn().working).toBe(false);
		expect(messages.transcript.pending).toMatchObject([
			{ request: { text: "Hello" }, state: "queued" },
		]);
	});

	it("every throttled send reaches the wire", async () => {
		const sent: string[] = [];
		serve({
			"input.submit": (input) => {
				sent.push(input.text);
				end(input.inputId, sent.length + 2);
				return Promise.resolve({ ok: true, sessionId: "s", handedOff: true });
			},
		});
		for (let index = 0; index < 5; index++)
			await control.send({
				sessionId: "s",
				text: String(index),
				delivery: "queue",
			});
		vi.useFakeTimers();
		try {
			const sixth = control.send({
				sessionId: "s",
				text: "5",
				delivery: "queue",
			});
			const seventh = control.send({
				sessionId: "s",
				text: "6",
				delivery: "queue",
			});
			await vi.advanceTimersByTimeAsync(10_001);
			expect(sent).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
			await expect(Promise.all([sixth, seventh])).resolves.toEqual([
				{ kind: "started" },
				{ kind: "started" },
			]);
		} finally {
			_resetRateLimit();
			vi.useRealTimers();
		}
	});

	it("an unknown interruption settles the starter while the queued handoff follows the server phase", async () => {
		const started = request();
		await received();
		reply({ ok: true, sessionId: "s", handedOff: true });
		await started;
		upsert("busy");
		inputId = "";
		const queued = control.send({
			sessionId: "s",
			inputId: "queued-input",
			text: "Queued",
			delivery: "queue",
		});
		await received();
		reply({ ok: true, sessionId: "s", handedOff: false });
		await expect(queued).resolves.toEqual({ kind: "waiting" });
		applySessionChange({
			_tag: "upsert",
			item: { ...row("idle"), lastTurnEndVersion: 2 },
		});
		expect(control.turn().working).toBe(false);
		applySessionChange({
			_tag: "upsert",
			item: { ...row("busy"), lastTurnEndVersion: 2 },
		});
		expect(control.turn().working).toBe(true);
		end("queued-input", 3);
		expect(control.turn().working).toBe(false);
	});

	it.each([
		false,
		true,
	])("a transport failure resolves failed and leaves working only for a busy row: %s", async (busy) => {
		const sent = request();
		await received();
		if (busy) upsert("busy");
		reject(new Error("socket closed"));
		await expect(sent).resolves.toEqual({ kind: "failed" });
		expect(control.turn().working).toBe(busy);
	});

	it("a refused steer resolves with the server reason", async () => {
		upsert("busy");
		const sent = control.send({
			sessionId: "s",
			text: "Steer",
			delivery: "steer",
		});
		await received();
		reply({ ok: false, reason: "model_differs" });
		await expect(sent).resolves.toEqual({
			kind: "refused",
			reason: "model_differs",
		});
		expect(control.turn().refusal).toMatchObject({
			reason: "model_differs",
		});
	});

	it.each([
		{
			_tag: "promoted",
			sessionId: "created",
			projectSlug: "project-a",
			text: "Hello",
		},
		{ _tag: "synchronized", attachments: [], promotedSessionId: "created" },
	] as const)("a draft's promotion on $_tag carries its in-flight send into its session", async (envelope) => {
		replaceRoute("/draft/draft-1?project=project-a");
		await runtime.dispose();
		let failCreate!: (error: Error) => void;
		const createReceived = new Promise<void>((received) =>
			serve({
				CreateSession: () =>
					new Promise((_, fail) => {
						failCreate = fail;
						received();
					}),
			}),
		);
		const sent = control.send({
			draft: {
				projectSlug: "project-a",
				originId: "browser",
				draftId: "draft-1",
				permissionMode: "ask",
			},
			inputId: "draft-input",
			text: "Hello",
			delivery: "queue",
		});
		const shownIn = (sessionId: string | null) =>
			control
				.localSendsIn(sessionId)
				.some((send) => send.message.uuid === "draft-input");
		await createReceived;
		expect(shownIn(null)).toBe(true);

		// Another draft's promotion leaves this send on its draft.
		applyInputDraft(envelope, { draft: "draft-2" });
		expect(shownIn(null)).toBe(true);

		// The sender follows the promotion before CreateSession replies.
		applyInputDraft(envelope, { draft: "draft-1" });
		expect(shownIn(null)).toBe(false);
		expect(shownIn("created")).toBe(true);

		failCreate(new Error("closed"));
		await sent;
		expect(shownIn("created")).toBe(false);
	});

	it("a draft's first send is one create that follows the placed session and works from its row", async () => {
		openSessionForSetup(null);
		replaceRoute("/new?project=project-a");
		await runtime.dispose();
		let replyCreate!: (reply: {
			projectSlug: string;
			sessionId: string;
		}) => void;
		serve({
			CreateSession: (payload) => {
				inputId = payload.firstMessage?.inputId ?? "";
				return new Promise((resolve) => {
					replyCreate = resolve;
				});
			},
		});
		const sent = control.send({
			draft: {
				projectSlug: "project-a",
				originId: "browser",
				draftId: "draft",
				permissionMode: "ask",
			},
			text: "Hello",
			delivery: "queue",
			onCreated: (id) => replaceRoute(`/s/${id}`),
		});
		await received();
		expect(control.turn().working).toBe(true);
		replyCreate({ projectSlug: "project-a", sessionId: "created" });
		await expect(sent).resolves.toEqual({ kind: "started" });
		expect(wire.requests.map(({ tag }) => tag)).not.toContain("input.submit");
		expect(routerState.path).toBe("/s/created");
		expect(selection.shown).toEqual({
			kind: "placed",
			project: "project-a",
			sessionId: "created",
		});
		// The session works from its row, which has not arrived yet.
		expect(control.turn().working).toBe(false);
		resetSessionFamily();
		const created = { ...row("busy"), id: "created" };
		applyFamilyFeedChange({ _tag: "snapshot", rows: [created] });
		expect(control.turn().working).toBe(true);
		applyFamilyFeedChange({
			_tag: "upsert",
			item: { ...row("idle"), id: "created", lastTurnEndVersion: 2 },
		});
		expect(control.turn().working).toBe(false);
		control.deleteTurn("created");
		applySessionChange({ _tag: "remove", id: "created" });
	});

	it("a draft's first turn that ends before its create reply stays idle", async () => {
		openSessionForSetup(null);
		replaceRoute("/new?project=project-a");
		await runtime.dispose();
		let replyCreate!: (reply: {
			projectSlug: string;
			sessionId: string;
		}) => void;
		serve({
			CreateSession: (payload) => {
				inputId = payload.firstMessage?.inputId ?? "";
				return new Promise((resolve) => {
					replyCreate = resolve;
				});
			},
		});
		const sent = control.send({
			draft: {
				projectSlug: "project-a",
				originId: "browser",
				draftId: "draft",
				permissionMode: "ask",
			},
			text: "Hello",
			delivery: "queue",
			onCreated: (id) => replaceRoute(`/s/${id}`),
		});
		await received();
		resetSessionFamily();
		applyFamilyFeedChange({
			_tag: "snapshot",
			rows: [
				{
					...row("idle"),
					id: "created",
					lastTurnEndVersion: 2,
					lastTurnEndInputId: inputId,
				},
			],
		});
		replyCreate({ projectSlug: "project-a", sessionId: "created" });
		await expect(sent).resolves.toEqual({ kind: "started" });
		expect(control.turn().working).toBe(false);
	});

	it("an accepted steer resolves waiting and ends with the running turn", async () => {
		upsert("busy");
		const sent = control.send({
			sessionId: "s",
			text: "Steer",
			delivery: "steer",
		});
		await received();
		reply({ ok: true, sessionId: "s", handedOff: true });
		await expect(sent).resolves.toEqual({ kind: "waiting" });
		end("original-turn");
		expect(control.turn().working).toBe(false);
	});

	it("the guess ignores rolled-up processing and prompts belonging to descendants or no session", async () => {
		applySessionChange({
			_tag: "upsert",
			item: {
				...row("idle"),
				processing: true,
				pendingQuestionCount: 2,
				pendingPermissionCount: 2,
			},
		});
		permissionsState.pendingQuestions = ["child", ""].map((sessionId) => ({
			toolId: sessionId || "unknown",
			sessionId,
			questions: [],
		}));
		const sent = request();
		await received();
		expect(
			control.localSendsIn("s").map((send) => send.message.uuid),
		).toContain(inputId);
		reply({ ok: true, sessionId: "s", handedOff: false });
		await sent;
		expect(control.turn().working).toBe(false);
	});
});
