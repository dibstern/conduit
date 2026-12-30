import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	RootMessage,
	RootTaskRun,
} from "../../../src/lib/contracts/root-tasks.js";
import { DeleteNeedsConfirm } from "../../../src/lib/contracts/ws-rpc.js";
import type { InstanceOption } from "../../../src/lib/frontend/stores/discovery.svelte.js";
import type { SessionInfo } from "../../../src/lib/frontend/types.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";

const world = await vi.hoisted(async () => ({
	/** Reactive, so askMoved's effect sees a row change after it starts waiting. */
	rows: new (await import("svelte/reactivity")).SvelteMap<
		string,
		SessionInfo
	>(),
	instances: [] as InstanceOption[],
	rpc: vi.fn(),
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: world.rpc,
}));
vi.mock("../../../src/lib/frontend/stores/discovery.svelte.js", () => ({
	getAvailableInstances: () => world.instances,
}));
vi.mock(
	"../../../src/lib/frontend/stores/session.svelte.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../src/lib/frontend/stores/session.svelte.js")
		>()),
		findSession: (id: string) => world.rows.get(id),
	}),
);

import {
	canStopTasks,
	confirmStuckStop,
	deleteAsking,
	nestTasks,
	stopBackgroundTasks,
	stoppingTasks,
} from "../../../src/lib/frontend/components/session/background-tasks.svelte.js";
import { instanceState } from "../../../src/lib/frontend/stores/instance.svelte.js";
import {
	resolveConfirm,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";
import {
	applySessionChange,
	resetSessionSubscription,
} from "../../../src/lib/frontend/transport/session-subscription.svelte.js";

const task = (id: string, parent?: string, more: Partial<RootTaskRun> = {}) =>
	rootTaskRun(id, id, {
		description: `Task ${id}`,
		...(parent ? { parent: { taskId: parent, runId: parent } } : {}),
		...more,
	});
/** What the root's message says of its open runs. */
const holds = (
	rootId: string,
	open: readonly RootTaskRun[],
	status: RootMessage["statuses"][string] = "working",
	...children: string[]
) =>
	applySessionChange({
		_tag: "roots",
		roots: [
			{
				rootId,
				open,
				ended: [],
				statuses: Object.fromEntries(
					[rootId, ...children].map((id) => [id, status]),
				),
			},
		],
	});
const row = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => {
	const session: SessionInfo = {
		id,
		title: id,
		status: "idle",
		projectSlug: "test",
		accountId: null,
		...extra,
	};
	world.rows.set(id, session);
	return session;
};
const instance = (
	id: string,
	driver: string,
	capabilities?: { supportsTaskStop: boolean },
) =>
	({
		id,
		driver,
		...(capabilities ? { capabilities } : {}),
	}) as unknown as InstanceOption;

/** Settle microtasks until `done` holds. */
async function until(done: () => boolean) {
	for (let i = 0; i < 30 && !done(); i++) await Promise.resolve();
}
const dialogOpened = () => until(() => uiState.confirmDialog !== null);
const lastToast = () => uiState.toasts.at(-1)?.title;

afterEach(() => {
	resolveConfirm(false);
	uiState.toasts = [];
	world.rows.clear();
	resetSessionSubscription();
	world.instances = [];
	instanceState.providerCapabilities = {};
	stoppingTasks.clear();
	world.rpc.mockReset();
	vi.useRealTimers();
});

describe("nestTasks", () => {
	const ids = (tasks: readonly RootTaskRun[]) =>
		nestTasks(tasks).map(({ task, depth }) => `${task.key.taskId}:${depth}`);

	it("puts each task under its listed parent, one level deeper", () => {
		expect(
			ids([
				task("child", "agent"),
				task("agent"),
				task("grand", "child"),
				task("shell"),
			]),
		).toEqual(["agent:0", "child:1", "grand:2", "shell:0"]);
	});

	it("stands a task on its own when its parent is off the list", () => {
		expect(ids([task("orphan", "gone"), task("solo")])).toEqual([
			"orphan:0",
			"solo:0",
		]);
	});

	it("still lists every task of a parent cycle once", () => {
		expect(ids([task("x", "y"), task("y", "x"), task("z")])).toEqual([
			"z:0",
			"x:0",
			"y:1",
		]);
	});
});

describe("canStopTasks", () => {
	it("is false without a session or a matching instance", () => {
		instanceState.providerCapabilities = {
			claude: { supportsTaskStop: true },
		} as never;
		world.instances = [instance("acct", "claude", { supportsTaskStop: true })];
		expect(canStopTasks(null)).toBe(false);
		expect(canStopTasks(undefined)).toBe(false);
		row("s", { accountId: "other" });
		expect(canStopTasks("s")).toBe(false);
		expect(canStopTasks("missing")).toBe(false);
	});

	it("reads the root's instance, preferring its own capabilities to the provider's", () => {
		instanceState.providerCapabilities = {
			claude: { supportsTaskStop: true },
		} as never;
		world.instances = [
			instance("own-no", "claude", { supportsTaskStop: false }),
			instance("own-yes", "opencode", { supportsTaskStop: true }),
			instance("provider", "claude"),
			instance("unknown", "opencode"),
		];
		row("root", { accountId: "own-yes" });
		holds("root", [], "working", "child");
		row("child", { accountId: "own-no" });
		expect(canStopTasks("child")).toBe(true);
		row("a", { accountId: "own-no" });
		expect(canStopTasks("a")).toBe(false);
		row("b", { accountId: "provider" });
		expect(canStopTasks("b")).toBe(true);
		row("c", { accountId: "unknown" });
		expect(canStopTasks("c")).toBe(false);
	});
});

describe("stopBackgroundTasks", () => {
	const listed = [task("agent"), task("nested", "agent"), task("other")];

	it("sends nothing without a session", async () => {
		await stopBackgroundTasks(null);
		expect(world.rpc).not.toHaveBeenCalled();
	});

	it("stops all at the child's root, marking every listed task until the window ends", async () => {
		vi.useFakeTimers();
		world.rpc.mockResolvedValue({ ok: true });
		row("root");
		holds("root", listed, "working", "child");
		await stopBackgroundTasks("child");
		expect(world.rpc).toHaveBeenCalledWith("StopTasks", {
			sessionId: "root",
			tasks: "all",
		});
		expect([...stoppingTasks]).toEqual(["agent", "nested", "other"]);
		vi.advanceTimersByTime(9_999);
		expect(stoppingTasks.size).toBe(3);
		vi.advanceTimersByTime(1);
		expect(stoppingTasks.size).toBe(0);
	});

	it("marks what the server says one task's stop reaches until the window ends", async () => {
		vi.useFakeTimers();
		world.rpc.mockResolvedValue({ ok: true, tasks: ["unheld", "agent"] });
		row("root");
		holds("root", listed);
		await stopBackgroundTasks("root", "agent");
		expect([...stoppingTasks]).toEqual(["agent", "unheld"]);
		vi.advanceTimersByTime(10_000);
		expect(stoppingTasks.size).toBe(0);
	});

	it("names the one task and nothing beneath it, and still sends an unlisted id", async () => {
		// A paired computer's older server does not say what else it stops.
		world.rpc.mockResolvedValue({ ok: true });
		row("root");
		holds("root", listed);
		await stopBackgroundTasks("root", "agent");
		await stopBackgroundTasks("root", "finished");
		row("bare");
		await stopBackgroundTasks("bare");
		expect(world.rpc.mock.calls).toEqual([
			["StopTasks", { sessionId: "root", tasks: ["agent"] }],
			["StopTasks", { sessionId: "root", tasks: ["finished"] }],
			["StopTasks", { sessionId: "bare", tasks: "all" }],
		]);
		expect([...stoppingTasks]).toEqual(["agent", "finished"]);
	});

	it.each([
		["agent", "Failed to stop background task"],
		[undefined, "Failed to stop background tasks"],
	])("clears the marks and toasts when stopping %s is refused", async (taskId, title) => {
		world.rpc.mockRejectedValue(new Error("refused"));
		row("root");
		holds("root", listed);
		await stopBackgroundTasks("root", taskId);
		expect(stoppingTasks.size).toBe(0);
		expect(lastToast()).toBe(title);
	});
});

describe("deleteAsking", () => {
	const target = { sessionId: "doomed", projectSlug: "test" } as Parameters<
		typeof deleteAsking
	>[0];
	const needsConfirm = (snapshotEntry: number) =>
		new DeleteNeedsConfirm({ snapshotEntry });

	it("deletes straight away when the server does not ask", async () => {
		world.rpc.mockResolvedValue({ ok: true });
		await expect(deleteAsking(target)).resolves.toEqual({ ok: true });
		expect(world.rpc).toHaveBeenCalledWith("DeleteSession", target);
	});

	it("rethrows any other failure", async () => {
		world.rpc.mockRejectedValue(new Error("boom"));
		await expect(deleteAsking(target)).rejects.toThrow("boom");
	});

	it("asks with the session's tasks, resends each refused entry, and stops when dismissed", async () => {
		holds("doomed", [task("agent")]);
		world.rpc
			.mockRejectedValueOnce(needsConfirm(4))
			.mockRejectedValueOnce(needsConfirm(5))
			.mockResolvedValueOnce({ ok: true });
		const deleted = deleteAsking(target);
		await dialogOpened();
		expect(uiState.confirmDialog).toMatchObject({ actionLabel: "Delete" });
		expect(uiState.confirmDialog?.text).toBe(
			"Deleting will end: (subagent): Task agent. Continue?",
		);
		resolveConfirm(true);
		await dialogOpened();
		resolveConfirm(true);
		await expect(deleted).resolves.toEqual({ ok: true });
		expect(world.rpc.mock.calls.map(([, input]) => input.confirm)).toEqual([
			undefined,
			4,
			5,
		]);

		world.rpc.mockRejectedValueOnce(needsConfirm(6));
		const dismissed = deleteAsking(target);
		await dialogOpened();
		resolveConfirm(false);
		await expect(dismissed).resolves.toBeUndefined();
	});

	it("names a paused task: the server knows it, and deleting ends it", async () => {
		holds("doomed", [task("agent", undefined, { paused: true })], "paused");
		world.rpc.mockRejectedValueOnce(needsConfirm(1));
		const deleted = deleteAsking(target);
		await dialogOpened();
		expect(uiState.confirmDialog?.text).toBe(
			"Deleting will end: (subagent): Task agent. Continue?",
		);
		resolveConfirm(false);
		await deleted;
	});

	it.each([
		["a task checking", [task("agent", undefined, { checking: true })]],
		["no tasks", []],
		["no root message", undefined],
	] as const)("calls the state unknown with %s", async (_name, open) => {
		if (open) holds("doomed", open);
		world.rpc.mockRejectedValueOnce(needsConfirm(1));
		const deleted = deleteAsking(target);
		await dialogOpened();
		expect(uiState.confirmDialog?.text).toBe(
			"Background state unknown. Deleting may end background work. Continue?",
		);
		resolveConfirm(false);
		await deleted;
	});

	it("shows one ask at a time", async () => {
		world.rpc.mockRejectedValue(needsConfirm(1));
		const first = deleteAsking(target);
		const second = deleteAsking({ ...target, sessionId: "next" });
		await dialogOpened();
		resolveConfirm(false);
		await first;
		await dialogOpened();
		expect(uiState.confirmDialog).not.toBeNull();
		resolveConfirm(false);
		await expect(second).resolves.toBeUndefined();
	});
});

describe("confirmStuckStop", () => {
	const stuck = (
		snapshotEntry: number,
		extra: Partial<NonNullable<SessionInfo["stopConfirm"]>> = {},
		open = [task("agent")],
	) => {
		holds("stuck", open);
		row("stuck", { stopConfirm: { snapshotEntry, ...extra } });
	};

	it("does nothing without a pending ask", async () => {
		await confirmStuckStop("stuck");
		expect(uiState.confirmDialog).toBeNull();
	});

	it.each([
		[{}, undefined, /^Stopping now will end: /, "Stop now"],
		[
			{ step: "end_session" as const },
			undefined,
			/^Closing will end: /,
			"Close now",
		],
		[
			{ step: "end_session" as const },
			[],
			/^Background state unknown\. Closing/,
			"Close now",
		],
	])("asks before confirming the shown entry: %#", async (extra, open, text, actionLabel) => {
		stuck(7, extra, open);
		world.rpc.mockResolvedValue(undefined);
		const confirmed = confirmStuckStop("stuck");
		await dialogOpened();
		expect(uiState.confirmDialog?.text).toMatch(text);
		expect(uiState.confirmDialog?.actionLabel).toBe(actionLabel);
		resolveConfirm(true);
		await confirmed;
		expect(world.rpc).toHaveBeenCalledWith("ConfirmEscalation", {
			sessionId: "stuck",
			snapshotEntry: 7,
		});
	});

	it("leaves the Stop waiting when cancelled", async () => {
		stuck(7);
		const confirmed = confirmStuckStop("stuck");
		await dialogOpened();
		resolveConfirm(false);
		await confirmed;
		expect(world.rpc).not.toHaveBeenCalled();
	});

	it("asks again when a newer snapshot arrives after the refusal", async () => {
		stuck(7);
		world.rpc
			.mockRejectedValueOnce(new Error("stale"))
			.mockResolvedValueOnce(undefined);
		const confirmed = confirmStuckStop("stuck");
		await dialogOpened();
		resolveConfirm(true);
		await until(() => world.rpc.mock.calls.length > 0);
		await until(() => false);
		// askMoved is now waiting on entry 7; only a reactive update can wake it.
		flushSync();
		expect(uiState.confirmDialog).toBeNull();
		stuck(8);
		flushSync();
		await dialogOpened();
		resolveConfirm(true);
		await confirmed;
		expect(
			world.rpc.mock.calls.map(([, input]) => input.snapshotEntry),
		).toEqual([7, 8]);
		expect(lastToast()).toBeUndefined();
	});

	it("toasts when the refusal names no newer snapshot within two seconds", async () => {
		vi.useFakeTimers();
		stuck(7);
		world.rpc.mockRejectedValue(new Error("refused"));
		const confirmed = confirmStuckStop("stuck");
		await dialogOpened();
		resolveConfirm(true);
		await vi.advanceTimersByTimeAsync(2_000);
		await confirmed;
		expect(world.rpc).toHaveBeenCalledOnce();
		expect(lastToast()).toBe("Failed to stop");
	});
});
