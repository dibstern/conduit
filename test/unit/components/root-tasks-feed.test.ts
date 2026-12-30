// Among the component tests because only there is a store's state reactive.
import { Deferred, Effect, ManagedRuntime, Stream } from "effect";
import { toStore } from "svelte/store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RootMessage } from "../../../src/lib/contracts/root-tasks.js";
import type { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import type { Envelope } from "../../../src/lib/domain/project-services/Services/read-model-subscription.js";
import {
	makeWsRpcClientsLayer,
	type WsRpcClients,
} from "../../../src/lib/frontend/transport/shared-client.js";
import { type HeldRoot, runsOf } from "../../../src/lib/root-tasks.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";
import { makeRpcStream, makeRpcWire } from "../../helpers/rpc-wire.js";

const runtimeMock = vi.hoisted(() => ({
	getRuntime: vi.fn(),
	runTransportEffect: vi.fn(),
}));
vi.mock("../../../src/lib/frontend/transport/runtime.js", () => runtimeMock);

import {
	rootTasks,
	viewRootTasks,
} from "../../../src/lib/frontend/stores/root-tasks.svelte.js";

type Feed = Effect.Success<
	ReturnType<typeof makeRpcStream<Envelope<RootMessage>, WsRpcError>>
>;
let feeds: Map<string, Deferred.Deferred<Feed>>;
let runtime: ManagedRuntime.ManagedRuntime<WsRpcClients, never>;

const message = (over: Partial<RootMessage> = {}): RootMessage => ({
	rootId: "root",
	open: [],
	ended: [],
	statuses: {},
	...over,
});
/** The stream a session's subscription opens, once it does. */
const feed = (sessionId: string) => {
	const opening = feeds.get(sessionId) ?? Deferred.makeUnsafe<Feed>();
	feeds.set(sessionId, opening);
	return opening;
};
/** Resolves once what the store holds satisfies `is`. */
const heldUntil = (is: (held: HeldRoot | undefined) => boolean) =>
	new Promise<void>((resolve) => {
		const stop = toStore(() => rootTasks.held).subscribe((held) => {
			if (!is(held)) return;
			resolve();
			queueMicrotask(() => stop());
		});
	});
/** Resolves once this many runs are held and `open` of them are open. */
const heldRuns = (size: number, open = size) =>
	heldUntil(
		(held) =>
			held?.runs.size === size &&
			[...held.runs.values()].filter(({ state }) => state === "open").length ===
				open,
	);
const send = async (
	sessionId: string,
	...envelopes: readonly Envelope<RootMessage>[]
) => {
	const opened = await Effect.runPromise(Deferred.await(feed(sessionId)));
	for (const envelope of envelopes)
		await Effect.runPromise(opened.emit(envelope));
};
const shown = (sessionId: string) =>
	runsOf(rootTasks.held, sessionId).map(
		(run) => `${run.description}: ${run.outcome ?? run.state}`,
	);

beforeEach(() => {
	feeds = new Map();
	const wire = makeRpcWire({
		SubscribeRootTasks: ({ sessionId }) =>
			Stream.unwrap(
				makeRpcStream<Envelope<RootMessage>, WsRpcError>().pipe(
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
	await runtime.dispose();
	vi.resetAllMocks();
});

it("holds the viewed root's runs and follows its messages", async () => {
	viewRootTasks("project", "root");
	const audit = rootTaskRun("audit", "1", { description: "Audit" });
	await send(
		"root",
		{ _tag: "snapshot", rows: [message({ open: [audit] })], sequence: 1 },
		{ _tag: "synchronized" },
	);
	await heldRuns(1);
	expect(shown("root")).toEqual(["Audit: open"]);
	await send("root", {
		_tag: "upsert",
		item: message({
			ended: [{ ...audit, state: "ended", outcome: "completed" }],
		}),
		sequence: 2,
	});
	await heldRuns(1, 0);
	expect(shown("root")).toEqual(["Audit: completed"]);
});

it("keeps showing a root while one of its child sessions is opened", async () => {
	viewRootTasks("project", "root");
	const agent = rootTaskRun("agent", "1", {
		description: "Agent",
		childSessionId: "child",
	});
	const shell = rootTaskRun("shell", "2", {
		description: "Shell",
		parent: agent.key,
		openedAt: 2,
	});
	const all = message({ open: [agent, shell] });
	await send("root", { _tag: "snapshot", rows: [all], sequence: 1 });
	await heldRuns(2);
	expect(shown("root")).toHaveLength(2);
	viewRootTasks("project", "child");
	expect(shown("child")).toEqual(["Shell: open"]);
	await send("child", {
		_tag: "snapshot",
		rows: [message({ open: [agent] })],
		sequence: 2,
	});
	await heldRuns(1);
	expect(shown("child")).toEqual([]);
});

it("lets go of a deleted root, and of a root when nothing is viewed", async () => {
	viewRootTasks("project", "root");
	const open = [rootTaskRun("audit", "1")];
	const snapshot = {
		_tag: "snapshot",
		rows: [message({ open })],
		sequence: 1,
	} as const;
	await send("root", snapshot);
	await heldRuns(1);
	await send("root", { _tag: "remove", id: "root", sequence: 2 });
	await heldUntil((held) => held === undefined);
	viewRootTasks("project", "other");
	await send("other", {
		...snapshot,
		rows: [message({ rootId: "other", open })],
	});
	await heldUntil((held) => held?.rootId === "other");
	viewRootTasks("project", null);
	expect(rootTasks.held).toBeUndefined();
});
