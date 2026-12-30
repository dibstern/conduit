// Among the component tests because only there is a store's state reactive.
import { Deferred, Effect, ManagedRuntime, Stream } from "effect";
import { toStore } from "svelte/store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import type {
	RootTasksEnvelope,
	WsRpcError,
} from "../../../src/lib/contracts/ws-rpc.js";
// First, so its effects find the modules it shares a cycle with already loaded.
import "../../../src/lib/frontend/stores/session.svelte.js";
import {
	machines,
	scopedId,
	scopedRoot,
} from "../../../src/lib/frontend/stores/environment-session.svelte.js";
import type { Machine } from "../../../src/lib/frontend/transport/environments.svelte.js";
import {
	makeWsRpcClientsLayer,
	type WsRpcClients,
} from "../../../src/lib/frontend/transport/shared-client.js";
import type { SessionInfo } from "../../../src/lib/frontend/types.js";
import {
	applyListedRoots,
	type HeldRoot,
	runsOf,
} from "../../../src/lib/root-tasks.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";
import { makeRpcStream, makeRpcWire } from "../../helpers/rpc-wire.js";

const runtimeMock = vi.hoisted(() => ({
	getRuntime: vi.fn(),
	runTransportEffect: vi.fn(),
}));
vi.mock("../../../src/lib/frontend/transport/runtime.js", () => runtimeMock);

import {
	heldRoot,
	viewRootTasks,
} from "../../../src/lib/frontend/stores/root-tasks.svelte.js";
import {
	applySessionChange,
	resetSessionSubscription,
} from "../../../src/lib/frontend/transport/session-subscription.svelte.js";

type Feed = Effect.Success<
	ReturnType<typeof makeRpcStream<RootTasksEnvelope, WsRpcError>>
>;
let feeds: Map<string, Deferred.Deferred<Feed>>;
let runtime: ManagedRuntime.ManagedRuntime<WsRpcClients, never>;

const message = (over: Partial<RootMessage> = {}): RootMessage => ({
	rootId: "root",
	open: [],
	ended: [],
	statuses: { [over.rootId ?? "root"]: "working" },
	...over,
});
/** The stream a session's subscription opens, once it does. */
const feed = (sessionId: string) => {
	const opening = feeds.get(sessionId) ?? Deferred.makeUnsafe<Feed>();
	feeds.set(sessionId, opening);
	return opening;
};
/** Resolves once what is held for `sessionId` satisfies `is`. */
const heldUntil = (
	sessionId: string,
	is: (held: HeldRoot | undefined) => boolean,
) =>
	new Promise<void>((resolve) => {
		const stop = toStore(() => heldRoot(sessionId)).subscribe((held) => {
			if (!is(held)) return;
			resolve();
			queueMicrotask(() => stop());
		});
	});
/** Resolves once a session shows exactly these runs. */
const showing = (sessionId: string, ...runs: readonly string[]) =>
	heldUntil(
		sessionId,
		(held) => JSON.stringify(told(held, sessionId)) === JSON.stringify(runs),
	);
const send = async (
	sessionId: string,
	...envelopes: readonly RootTasksEnvelope[]
) => {
	const opened = await Effect.runPromise(Deferred.await(feed(sessionId)));
	for (const envelope of envelopes)
		await Effect.runPromise(opened.emit(envelope));
};
const told = (held: HeldRoot | undefined, sessionId: string) =>
	runsOf(held, sessionId).map(
		(run) => `${run.description}: ${run.outcome ?? run.state}`,
	);
const shown = (sessionId: string) => told(heldRoot(sessionId), sessionId);

const row = (id: string): SessionInfo => ({
	id,
	title: id,
	status: "idle",
	projectSlug: "project",
	accountId: null,
});
let sequence = 0;
/** The session list lists exactly these rows, as a new connection's snapshot does. */
const listRows = (...ids: readonly string[]) =>
	applySessionChange({
		_tag: "snapshot",
		rows: ids.map(row),
		sequence: ++sequence,
	});
const listRoots = (...roots: readonly RootMessage[]) =>
	applySessionChange({ _tag: "roots", roots });
/** What the list says of a root it follows no longer. */
const gone = (rootId: string) => message({ rootId, statuses: {} });
const run = (description: string) =>
	rootTaskRun(description, "1", { description });

beforeEach(() => {
	feeds = new Map();
	const wire = makeRpcWire({
		SubscribeRootTasks: ({ sessionId }) =>
			Stream.unwrap(
				makeRpcStream<RootTasksEnvelope, WsRpcError>().pipe(
					Effect.map((opened) => {
						Deferred.doneUnsafe(feed(sessionId), Effect.succeed(opened));
						return opened.stream;
					}),
				),
			),
	});
	runtime = ManagedRuntime.make(makeWsRpcClientsLayer(wire.connect));
	runtimeMock.getRuntime.mockResolvedValue(runtime);
	runtimeMock.runTransportEffect.mockImplementation((effect) =>
		runtime.runPromise(effect),
	);
});
afterEach(async () => {
	viewRootTasks("project", null);
	resetSessionSubscription();
	machines.clear();
	await runtime.dispose();
	vi.resetAllMocks();
});

it("holds the viewed root's runs and follows its messages", async () => {
	viewRootTasks("project", "root");
	const audit = run("Audit");
	await send(
		"root",
		{ _tag: "snapshot", rows: [message({ open: [audit] })], sequence: 1 },
		{ _tag: "synchronized" },
	);
	await showing("root", "Audit: open");
	await send("root", {
		_tag: "upsert",
		item: message({
			ended: [{ ...audit, state: "ended", outcome: "completed" }],
		}),
		sequence: 2,
	});
	await showing("root", "Audit: completed");
});

it("shows a child session from its root's list copy until its own stream speaks", async () => {
	const agent = { ...run("Agent"), childSessionId: "child" };
	const shell = { ...run("Shell"), parent: agent.key, openedAt: 2 };
	const both = message({
		open: [agent, shell],
		statuses: { root: "working", child: "working" },
	});
	listRows("root");
	listRoots(both);
	viewRootTasks("project", "child");
	expect(shown("child")).toEqual(["Shell: open"]);
	await send("child", {
		_tag: "snapshot",
		rows: [{ ...both, open: [agent] }],
		sequence: 2,
	});
	await showing("child");
	// The root is the same root, so it reads the same stream.
	expect(shown("root")).toEqual(["Agent: open"]);
});

it("shows an opened root from its own stream, whatever the list says before or after", async () => {
	listRows("root");
	listRoots(message({ open: [run("Listed first")] }));
	viewRootTasks("project", "root");
	expect(shown("root")).toEqual(["Listed first: open"]);
	await send("root", {
		_tag: "snapshot",
		rows: [message({ open: [run("Opened")] })],
		sequence: 1,
	});
	await showing("root", "Opened: open");
	listRoots(message({ open: [run("Listed later")] }));
	expect(shown("root")).toEqual(["Opened: open"]);
	// Its stream closed, so what it said goes and the list's latest shows.
	viewRootTasks("project", null);
	expect(shown("root")).toEqual(["Listed later: open"]);
});

it("replaces a listed root whole, so a run that ended while the browser was away is gone", () => {
	listRows("root", "quiet");
	listRoots(
		message({ open: [run("Audit")] }),
		message({ rootId: "quiet", statuses: { quiet: "idle" } }),
	);
	expect(shown("root")).toEqual(["Audit: open"]);
	expect(heldRoot("quiet")?.statuses).toEqual({ quiet: "idle" });
	listRows("root", "quiet");
	listRoots(message({ statuses: { root: "idle" } }));
	expect(shown("root")).toEqual([]);
	expect(heldRoot("root")?.statuses).toEqual({ root: "idle" });
});

it("keeps the list's copy of a root whose row leaves until the list lets it go, and the opened one after", async () => {
	listRows("root", "other");
	listRoots(
		message({ open: [run("Listed")] }),
		message({ rootId: "other", open: [run("Other")] }),
	);
	viewRootTasks("project", "root");
	await send("root", {
		_tag: "snapshot",
		rows: [message({ open: [run("Opened")] })],
		sequence: 1,
	});
	await showing("root", "Opened: open");
	applySessionChange({ _tag: "remove", id: "root", sequence: ++sequence });
	listRows("another");
	expect(shown("other")).toEqual(["Other: open"]);
	listRoots(gone("root"), gone("other"));
	expect(heldRoot("other")).toBeUndefined();
	expect(shown("root")).toEqual(["Opened: open"]);
	viewRootTasks("project", null);
	expect(heldRoot("root")).toBeUndefined();
	listRoots(message({ open: [run("Back")] }));
	expect(shown("root")).toEqual(["Back: open"]);
});

it("holds only what the first message of a new connection lists, though it lists nothing", () => {
	listRows("root");
	listRoots(message({ open: [run("Audit")] }), message({ rootId: "archived" }));
	const whole = (...roots: readonly RootMessage[]) =>
		applySessionChange({ _tag: "roots", whole: true, roots });
	whole(message({ open: [run("Audit")] }));
	expect(shown("root")).toEqual(["Audit: open"]);
	expect(heldRoot("archived")).toBeUndefined();
	whole();
	expect(heldRoot("root")).toBeUndefined();
});

it("lets go of a deleted root, and of a root when nothing is viewed", async () => {
	viewRootTasks("project", "root");
	const snapshot = {
		_tag: "snapshot",
		rows: [message({ open: [run("Audit")] })],
		sequence: 1,
	} as const;
	await send("root", snapshot);
	await showing("root", "Audit: open");
	await send("root", { _tag: "remove", id: "root", sequence: 2 });
	await heldUntil("root", (held) => held === undefined);
	viewRootTasks("project", "other");
	await send("other", {
		...snapshot,
		rows: [message({ rootId: "other", open: [run("Audit")] })],
	});
	await showing("other", "Audit: open");
	viewRootTasks("project", null);
	expect(heldRoot("other")).toBeUndefined();
});

it("keeps two computers' roots of one id apart, and a removed computer's go with it", () => {
	const owner = {
		environmentId: "00000000-0000-4000-8000-000000000001",
		grantId: "00000000-0000-4000-8000-000000000002",
	};
	const paired = scopedId(owner, "root");
	const agent = { ...run("Theirs"), childSessionId: "child" };
	const machine = {
		profile: owner,
		roots: applyListedRoots(new Map(), {
			roots: [
				scopedRoot(owner, message({ open: [agent] })),
				scopedRoot(owner, message({ rootId: "archived", open: [agent] })),
			],
		}),
	} as unknown as Machine;
	machines.set(owner.environmentId, machine);
	listRows("root");
	listRoots(message({ open: [run("Ours")] }));
	expect(shown("root")).toEqual(["Ours: open"]);
	expect(shown(paired)).toEqual(["Theirs: open"]);
	expect(runsOf(heldRoot(paired), paired)[0]?.childSessionId).toBe(
		scopedId(owner, "child"),
	);
	// Its server's word that it follows the root no longer lets go of its copy, and of no other.
	const archived = scopedId(owner, "archived");
	expect(shown(archived)).toEqual(["Theirs: open"]);
	const gone = { rootId: "archived", open: [], ended: [], statuses: {} };
	machine.roots = applyListedRoots(machine.roots, {
		roots: [scopedRoot(owner, gone)],
	});
	expect(heldRoot(archived)).toBeUndefined();
	expect(shown(paired)).toEqual(["Theirs: open"]);
	machines.delete(owner.environmentId);
	expect(heldRoot(paired)).toBeUndefined();
});
