import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatus } from "../../../src/lib/contracts/providers/opencode-sdk.js";
import {
	createOpenCodeReconciler,
	type EmitToDirectory,
	type OpenCodeReconcileClient,
} from "../../../src/lib/domain/daemon/Layers/opencode-instances-reconcile.js";
import { createSilentLogger } from "../../../src/lib/logger.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

// Failure modes: reads outlive reset/stop, reuse of the same client bypasses
// invalidation, or removing and re-adding a directory accepts its old reads.
describe("OpenCode reconcile read fencing", () => {
	let reconciler: ReturnType<typeof createOpenCodeReconciler>;
	const emit = vi.fn<EmitToDirectory>();
	const onChange = vi.fn<() => void>();
	const directory = "/project";

	beforeEach(() => {
		vi.useFakeTimers();
		emit.mockClear();
		onChange.mockClear();
		reconciler = createOpenCodeReconciler({
			emit,
			onChange,
			log: createSilentLogger(),
			pollIntervalMs: 10,
		});
	});

	afterEach(() => {
		reconciler.reset();
		vi.useRealTimers();
	});

	it.each([
		"reset",
		"reset and reconnect",
		"forget and resubscribe",
	])("ignores deferred list reads after %s", async (action) => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const permissions = deferred<{ id: string }[]>();
		const questions = deferred<{ id: string }[]>();
		const client: OpenCodeReconcileClient = {
			session: {
				statuses: vi
					.fn<OpenCodeReconcileClient["session"]["statuses"]>()
					.mockReturnValueOnce(statuses.promise)
					.mockResolvedValue({}),
			},
			permission: {
				list: vi
					.fn<OpenCodeReconcileClient["permission"]["list"]>()
					.mockReturnValueOnce(permissions.promise)
					.mockResolvedValue([]),
			},
			question: {
				list: vi
					.fn<OpenCodeReconcileClient["question"]["list"]>()
					.mockReturnValueOnce(questions.promise)
					.mockResolvedValue([]),
			},
		};
		const oldRead = reconciler.reconcile(client, [directory]);
		if (action === "forget and resubscribe") reconciler.forget(directory);
		else reconciler.reset();
		if (action !== "reset") await reconciler.reconcile(client, [directory]);

		statuses.resolve({ "old-session": { type: "busy" } });
		permissions.resolve([{ id: "old-permission" }]);
		questions.resolve([{ id: "old-question" }]);
		await oldRead;

		expect(emit).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();
		expect(reconciler.active()).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		"reset",
		"reset and reconnect",
		"forget and resubscribe",
	])("ignores a deferred status poll after %s", async (action) => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client: OpenCodeReconcileClient = {
			session: {
				statuses: vi
					.fn<OpenCodeReconcileClient["session"]["statuses"]>()
					.mockResolvedValueOnce({ "old-session": { type: "busy" } })
					.mockReturnValueOnce(statuses.promise)
					.mockResolvedValue({}),
			},
			permission: { list: async () => [] },
			question: { list: async () => [] },
		};
		await reconciler.reconcile(client, [directory]);
		await vi.advanceTimersByTimeAsync(10);
		expect(client.session.statuses).toHaveBeenCalledTimes(2);
		if (action === "forget and resubscribe") reconciler.forget(directory);
		else reconciler.reset();
		if (action !== "reset") await reconciler.reconcile(client, [directory]);
		emit.mockClear();
		onChange.mockClear();

		statuses.resolve({ "old-session": { type: "busy" } });
		await vi.advanceTimersByTimeAsync(0);

		expect(emit).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();
		expect(reconciler.active()).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});
});

// Failure modes: a status read sampled before a session's newest streamed
// status overwrites it (idle settles a running turn, busy pins a finished
// one), including busy -> idle -> busy while the read is out; a fence so broad
// that a missed idle is never healed; or a change on one session blocking
// another session's correction.
describe("OpenCode status reads fenced by streamed status", () => {
	const directory = "/project";
	const emit = vi.fn<EmitToDirectory>();
	let reconciler: ReturnType<typeof createOpenCodeReconciler>;
	const status = (sessionID: string, type: SessionStatus["type"]) => ({
		id: `evt_${sessionID}_${type}`,
		type: "session.status",
		properties: { sessionID, status: { type } },
	});
	const emitted = () =>
		emit.mock.calls.map(([, { properties }]) => [
			properties?.["sessionID"],
			(properties?.["status"] as SessionStatus).type,
		]);

	const pollClient = (read: Promise<Record<string, SessionStatus>>) => ({
		session: {
			statuses: vi
				.fn<OpenCodeReconcileClient["session"]["statuses"]>()
				.mockResolvedValueOnce({})
				.mockReturnValueOnce(read),
		},
		permission: { list: async () => [] },
		question: { list: async () => [] },
	});

	beforeEach(() => {
		vi.useFakeTimers();
		emit.mockClear();
		reconciler = createOpenCodeReconciler({
			emit,
			log: createSilentLogger(),
			pollIntervalMs: 10,
		});
	});

	afterEach(() => {
		reconciler.reset();
		vi.useRealTimers();
	});

	it.each([
		"poll",
		"reconcile",
	])("a %s ignores idle sampled before a native user input was accepted", async (readKind) => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client = pollClient(statuses.promise);
		await reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		const read =
			readKind === "reconcile"
				? reconciler.reconcile(client, [directory])
				: Promise.resolve();
		if (readKind === "poll") await vi.advanceTimersByTimeAsync(10);
		expect(client.session.statuses).toHaveBeenCalledTimes(2);
		reconciler.observe(directory, {
			id: "native-user",
			type: "message.updated",
			properties: { info: { id: "u", sessionID: "s", role: "user" } },
		});
		statuses.resolve({});
		await read;
		await vi.advanceTimersByTimeAsync(0);
		expect(emitted()).toEqual([]);
		expect(reconciler.active()).toBe(true);
	});

	it("a poll settles idle sampled before an assistant message", async () => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client = pollClient(statuses.promise);
		await reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		await vi.advanceTimersByTimeAsync(10);
		reconciler.observe(directory, {
			id: "assistant",
			type: "message.updated",
			properties: { info: { id: "a", sessionID: "s", role: "assistant" } },
		});
		statuses.resolve({});
		await vi.advanceTimersByTimeAsync(0);
		expect(emitted()).toEqual([["s", "idle"]]);
		expect(reconciler.active()).toBe(false);
	});

	it.each([
		{
			name: "a stale idle after busy -> idle -> busy",
			sent: [["s", "busy"]],
			during: [
				["s", "idle"],
				["s", "busy"],
			],
			read: {},
			active: true,
		},
		{
			name: "a stale busy after idle",
			sent: [
				["s", "busy"],
				["t", "busy"],
			],
			during: [["s", "idle"]],
			read: { s: { type: "busy" }, t: { type: "busy" } },
			active: true,
		},
	] as const)("a poll ignores $name", async ({
		sent,
		during,
		read,
		active,
	}) => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client = pollClient(statuses.promise);
		await reconciler.reconcile(client, [directory]);
		for (const [id, type] of sent)
			reconciler.observe(directory, status(id, type));
		await vi.advanceTimersByTimeAsync(10);
		expect(client.session.statuses).toHaveBeenCalledTimes(2);
		for (const [id, type] of during)
			reconciler.observe(directory, status(id, type));

		statuses.resolve(read as Record<string, SessionStatus>);
		await vi.advanceTimersByTimeAsync(0);

		expect(emitted()).toEqual([]);
		expect(reconciler.active()).toBe(active);
	});

	it("a reconcile ignores a session that went busy after the read was sent", async () => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client: OpenCodeReconcileClient = {
			session: { statuses: () => statuses.promise },
			permission: { list: async () => [] },
			question: { list: async () => [] },
		};
		const read = reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		statuses.resolve({});
		await read;

		expect(emitted()).toEqual([]);
		expect(reconciler.active()).toBe(true);
	});

	it("still heals a missed idle when only another session changed", async () => {
		const statuses = deferred<Record<string, SessionStatus>>();
		const client = pollClient(statuses.promise);
		await reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		reconciler.observe(directory, status("t", "busy"));
		await vi.advanceTimersByTimeAsync(10);
		reconciler.observe(directory, status("t", "idle"));

		statuses.resolve({ t: { type: "busy" } });
		await vi.advanceTimersByTimeAsync(0);

		expect(emitted()).toEqual([["s", "idle"]]);
		expect(reconciler.active()).toBe(false);
	});
});

// Failure modes: a prompt's reply or rejection leaves it pending (or another
// kind's prompt is cleared); a malformed event counts as demand; a reconcile
// drops the busy sessions or pending prompts it read, replays them to every
// subscriber instead of the one that asked, or reports success for a
// directory it could not read; a poll re-emits an unchanged busy status, stops
// after one failed read, or keeps running once nothing is busy; and the
// default poll interval ignores the test override.
describe("OpenCode reconcile demand", () => {
	const directory = "/project";
	const emit = vi.fn<EmitToDirectory>();
	const onChange = vi.fn<() => void>();
	const log = { ...createSilentLogger(), warn: vi.fn(), debug: vi.fn() };
	let reconciler: ReturnType<typeof createOpenCodeReconciler>;
	const prompt = (type: string, properties: Record<string, unknown>) => ({
		id: `evt_${type}`,
		type,
		properties,
	});
	const status = (sessionID: string, type: "busy" | "idle") =>
		prompt("session.status", { sessionID, status: { type } });
	const statusClient = (
		statuses: OpenCodeReconcileClient["session"]["statuses"],
	): OpenCodeReconcileClient => ({
		session: { statuses: vi.fn(statuses) },
		permission: { list: async () => [] },
		question: { list: async () => [] },
	});
	const sent = (mock: typeof emit) =>
		mock.mock.calls.map(([dir, { type, properties }]) => [
			dir,
			type,
			properties,
		]);

	beforeEach(() => {
		vi.useFakeTimers();
		emit.mockClear();
		onChange.mockClear();
		log.warn.mockClear();
		log.debug.mockClear();
		reconciler = createOpenCodeReconciler({
			emit,
			onChange,
			log,
			pollIntervalMs: 10,
		});
	});

	afterEach(() => {
		reconciler.reset();
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("tracks each prompt from its ask until its reply or rejection", () => {
		reconciler.observe(directory, prompt("permission.asked", { id: "p" }));
		expect(reconciler.active()).toBe(true);
		reconciler.observe(directory, prompt("question.asked", { id: "p" }));
		reconciler.observe(
			directory,
			prompt("permission.replied", { requestID: "p" }),
		);
		expect(reconciler.active()).toBe(true);
		reconciler.observe(
			directory,
			prompt("question.rejected", { requestID: "p" }),
		);
		expect(reconciler.active()).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it("keeps a prompt pending through events that do not settle it", () => {
		reconciler.observe(directory, prompt("permission.asked", { id: "p" }));
		reconciler.observe(directory, prompt("permission.replied", { id: "p" }));
		reconciler.observe(
			directory,
			prompt("permission.updated", { requestID: "p" }),
		);
		reconciler.observe(
			directory,
			prompt("question.replied", { requestID: "p" }),
		);
		reconciler.observe(
			"/other",
			prompt("permission.replied", { requestID: "p" }),
		);
		expect(reconciler.active()).toBe(true);
	});

	it.each([
		["an ask without an id", prompt("permission.asked", {})],
		["another kind's ask", prompt("tool.asked", { id: "p" })],
		[
			"a status without a session",
			prompt("session.status", { status: { type: "busy" } }),
		],
		[
			"a status without a type",
			prompt("session.status", { sessionID: "s", status: {} }),
		],
		[
			"a null status",
			prompt("session.status", { sessionID: "s", status: null }),
		],
		[
			"an unknown status",
			prompt("session.status", {
				sessionID: "s",
				status: { type: "compacting" },
			}),
		],
		[
			"an assistant message",
			prompt("message.updated", {
				info: { role: "assistant", sessionID: "s" },
			}),
		],
	])("ignores %s", (_name, event) => {
		reconciler.observe(directory, event);
		expect(reconciler.active()).toBe(false);
		expect(onChange).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("replays busy sessions and pending prompts once to the subscriber that asked", async () => {
		const late = vi.fn<EmitToDirectory>();
		const client: OpenCodeReconcileClient = {
			session: {
				statuses: vi.fn(async () => ({
					s: { type: "busy" as const },
					r: { type: "retry" as const, attempt: 1, message: "m", next: 5 },
				})),
			},
			permission: { list: async () => [{ id: "p1" }] },
			question: { list: async () => [{ id: "q1" }] },
		};
		expect(
			await reconciler.reconcile(client, [directory, directory], late),
		).toBe(true);

		expect(client.session.statuses).toHaveBeenCalledTimes(1);
		expect(emit).not.toHaveBeenCalled();
		expect(sent(late)).toEqual([
			[
				directory,
				"session.status",
				{ sessionID: "s", status: { type: "busy" } },
			],
			[
				directory,
				"session.status",
				{
					sessionID: "r",
					status: { type: "retry", attempt: 1, message: "m", next: 5 },
				},
			],
			[directory, "permission.asked", { id: "p1" }],
			[directory, "question.asked", { id: "q1" }],
		]);
		expect(reconciler.active()).toBe(true);
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("settles prompts a reconcile no longer lists", async () => {
		reconciler.observe(directory, prompt("permission.asked", { id: "gone" }));
		await reconciler.reconcile(
			statusClient(async () => ({})),
			[directory],
		);
		expect(reconciler.active()).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it("resolves false and logs when a directory cannot be read", async () => {
		const client = statusClient(async (dir) => {
			if (dir === "/broken") throw new Error("offline");
			return {};
		});
		expect(await reconciler.reconcile(client, [directory, "/broken"])).toBe(
			false,
		);
		expect(log.warn).toHaveBeenCalledWith("OpenCode reconcile failed", {
			directory: "/broken",
			error: new Error("offline"),
		});
	});

	it("polls through a failed read, emits only changed statuses, and stops once idle", async () => {
		const reads: Array<Record<string, SessionStatus> | Error> = [
			new Error("timeout"),
			{ s: { type: "retry", attempt: 1, message: "m", next: 5 } },
			{ s: { type: "retry", attempt: 2, message: "m", next: 5 } },
			{},
		];
		const client = statusClient(async () => ({}));
		await reconciler.reconcile(client, [directory]);
		vi.mocked(client.session.statuses).mockImplementation(async () => {
			const read = reads.shift();
			if (read instanceof Error) throw read;
			return read ?? {};
		});
		reconciler.observe(directory, status("s", "busy"));

		await vi.advanceTimersByTimeAsync(10);
		expect(log.debug).toHaveBeenCalledWith("OpenCode status poll failed", {
			directory,
			error: new Error("timeout"),
		});
		await vi.advanceTimersByTimeAsync(10);
		await vi.advanceTimersByTimeAsync(10);
		expect(sent(emit)).toEqual([
			[
				directory,
				"session.status",
				{
					sessionID: "s",
					status: { type: "retry", attempt: 1, message: "m", next: 5 },
				},
			],
		]);
		await vi.advanceTimersByTimeAsync(10);
		expect(sent(emit)).toHaveLength(2);
		expect(sent(emit)[1]).toEqual([
			directory,
			"session.status",
			{ sessionID: "s", status: { type: "idle" } },
		]);
		expect(reconciler.active()).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		expect(client.session.statuses).toHaveBeenCalledTimes(5);
	});

	it("does not poll before a reconcile names a client", async () => {
		reconciler.observe(directory, status("s", "busy"));
		expect(reconciler.active()).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("forget drops a directory's demand and its poll, called as bare callbacks", async () => {
		const { reconcile, observe, forget, active } = reconciler;
		await reconcile(
			statusClient(async () => ({})),
			[directory],
		);
		observe(directory, status("s", "busy"));
		observe("/other", prompt("question.asked", { id: "q" }));
		expect(vi.getTimerCount()).toBe(1);
		forget(directory);
		expect(vi.getTimerCount()).toBe(0);
		expect(active()).toBe(true);
		forget("/other");
		expect(active()).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ override: "25", interval: 25 },
		{ override: undefined, interval: 3_000 },
	])("without an interval, polls every $interval ms under test", async ({
		override,
		interval,
	}) => {
		if (override !== undefined)
			vi.stubEnv("CONDUIT_TEST_OPENCODE_STATUS_POLL_INTERVAL_MS", override);
		else vi.stubEnv("CONDUIT_TEST_OPENCODE_STATUS_POLL_INTERVAL_MS", undefined);
		reconciler = createOpenCodeReconciler({ emit, log });
		const client = statusClient(async () => ({}));
		await reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		await vi.advanceTimersByTimeAsync(interval - 1);
		expect(client.session.statuses).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(client.session.statuses).toHaveBeenCalledTimes(2);
	});

	it("polls every 3 seconds outside tests", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("CONDUIT_TEST_OPENCODE_STATUS_POLL_INTERVAL_MS", "25");
		reconciler = createOpenCodeReconciler({ emit, log });
		const client = statusClient(async () => ({}));
		await reconciler.reconcile(client, [directory]);
		reconciler.observe(directory, status("s", "busy"));
		await vi.advanceTimersByTimeAsync(2_999);
		expect(client.session.statuses).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(client.session.statuses).toHaveBeenCalledTimes(2);
	});
});
