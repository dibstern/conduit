// @vitest-environment jsdom
import { Effect, ManagedRuntime, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchProgress } from "../../../src/lib/contracts/launch-progress.js";
import type { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import {
	makeWsRpcClientsLayer,
	type WsRpcClients,
} from "../../../src/lib/frontend/transport/shared-client.js";
import { makeRpcStream, makeRpcWire } from "../../helpers/rpc-wire.js";

const runtimeMock = vi.hoisted(() => ({
	getRuntime: vi.fn(),
	runTransportEffect: vi.fn(),
}));
vi.mock("../../../src/lib/frontend/transport/runtime.js", () => runtimeMock);

import {
	launchProgress,
	watchLaunchProgress,
} from "../../../src/lib/frontend/stores/launch-progress.svelte.js";

// How the browser's copy could mislead:
// 1. it never subscribes, or not on the control socket with the draft id;
// 2. an older frame replaces a newer one;
// 3. the subscription outlives the finished launch;
// 4. a relaunch still shows the last attempt, or drops an outcome it heard first;
// 5. without a final frame, the watch never ends after CreateSession answers;
// 6. a session made, the watch ends when CreateSession answers, not when its preparation does.

const progress = (
	sequence: number,
	phase: LaunchProgress["phase"],
): LaunchProgress => ({
	launchId: "launch-1",
	phase,
	steps: [{ id: "branch", status: phase === "running" ? "running" : "done" }],
	sequence,
});

type Feed = Effect.Success<
	ReturnType<typeof makeRpcStream<LaunchProgress, WsRpcError>>
>;

/** The nth time something happens, awaitable before or after it does. */
const occurrences = <A>() => {
	const slots: { promise: Promise<A>; resolve: (value: A) => void }[] = [];
	const slot = (index: number) => {
		const existing = slots[index];
		if (existing) return existing;
		let resolve: (value: A) => void = () => undefined;
		const promise = new Promise<A>((done) => {
			resolve = done;
		});
		slots[index] = { promise, resolve };
		return { promise, resolve };
	};
	let seen = 0;
	return {
		record: (value: A) => slot(seen++).resolve(value),
		nth: (index: number) => slot(index).promise,
	};
};

let feeds: ReturnType<typeof occurrences<Feed>>;
let interrupts: ReturnType<typeof occurrences<string>>;
let wire: ReturnType<typeof makeRpcWire>;
let runtime: ManagedRuntime.ManagedRuntime<WsRpcClients, never>;
beforeEach(() => {
	feeds = occurrences();
	interrupts = occurrences();
	wire = makeRpcWire(
		{
			SubscribeLaunchProgress: () =>
				Stream.unwrap(
					makeRpcStream<LaunchProgress, WsRpcError>().pipe(
						Effect.map((feed) => {
							feeds.record(feed);
							return feed.stream;
						}),
					),
				),
		},
		{
			beforeSend: (frame) =>
				Effect.sync(() => {
					if (frame._tag === "Interrupt")
						interrupts.record(String(frame.requestId));
				}),
		},
	);
	runtime = ManagedRuntime.make(makeWsRpcClientsLayer(wire.connect));
	runtimeMock.getRuntime.mockResolvedValue(runtime);
	runtimeMock.runTransportEffect.mockImplementation((effect) =>
		runtime.runPromise(effect),
	);
});
afterEach(async () => {
	vi.useRealTimers();
	launchProgress.clear();
	await runtime.dispose();
	runtimeMock.getRuntime.mockReset();
	runtimeMock.runTransportEffect.mockReset();
});

const subscriptions = () =>
	wire.requests.filter((request) => request.tag === "SubscribeLaunchProgress");

describe("launch progress feed", () => {
	it("follows a draft's launch on the control socket until it finishes", async () => {
		watchLaunchProgress("draft-1", "launch-1");
		const feed = await feeds.nth(0);
		expect(subscriptions()).toMatchObject([
			{ trafficClass: "control", payload: { launchId: "launch-1" } },
		]);

		// Shown, the stale "done" would end the watch before the real outcome.
		await Effect.runPromise(
			feed.emit(
				progress(3, "running"),
				progress(2, "done"),
				progress(4, "done"),
			),
		);
		expect(await interrupts.nth(0)).toBe(String(subscriptions()[0]?.id));
		expect(launchProgress.get("draft-1")).toMatchObject({
			sequence: 4,
			phase: "done",
		});
	});

	it("starts a relaunch clean and ends a watch whose final frame never comes", async () => {
		watchLaunchProgress("draft-1", "launch-1");
		await Effect.runPromise(
			(await feeds.nth(0)).emit(progress(4, "running"), progress(5, "failed")),
		);
		await interrupts.nth(0);
		expect(launchProgress.get("draft-1")?.sequence).toBe(5);

		watchLaunchProgress("draft-1", "launch-2");
		expect(launchProgress.has("draft-1")).toBe(false);
		// A launch can finish before its subscription attaches; the outcome is its first frame.
		await Effect.runPromise((await feeds.nth(1)).emit(progress(6, "done")));
		await interrupts.nth(1);
		expect(launchProgress.get("draft-1")).toMatchObject({
			sequence: 6,
			phase: "done",
		});

		const release = watchLaunchProgress("draft-1", "launch-3");
		await feeds.nth(2);
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		release();
		vi.advanceTimersByTime(5_000);
		vi.useRealTimers();
		expect(await interrupts.nth(2)).toBe(String(subscriptions()[2]?.id));
	});

	it("follows a preparing session's launch past CreateSession's answer", async () => {
		const release = watchLaunchProgress("draft-1", "launch-1");
		const feed = await feeds.nth(0);
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		release("session-1");
		release();
		vi.advanceTimersByTime(5_000);
		vi.useRealTimers();

		await Effect.runPromise(
			feed.emit(progress(7, "running"), progress(8, "done")),
		);
		expect(await interrupts.nth(0)).toBe(String(subscriptions()[0]?.id));
		expect(launchProgress.get("session-1")).toMatchObject({
			sequence: 8,
			phase: "done",
		});
	});
});
