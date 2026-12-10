import { afterEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
	rpc: vi.fn(),
	refresh: vi.fn(),
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: transport.rpc,
}));
vi.mock("../../../src/lib/frontend/stores/session-list.svelte.js", () => ({
	refreshListedSessions: transport.refresh,
}));
vi.mock("../../../src/lib/frontend/stores/client-identity.js", () => ({
	getBrowserClientId: () => "client",
}));

import {
	runBulkChange,
	runBulkSnooze,
} from "../../../src/lib/frontend/components/session/session-list-bulk-actions.js";
import {
	resolveConfirm,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";
import type { SessionInfo } from "../../../src/lib/frontend/types.js";
import { formatSnoozeTime } from "../../../src/lib/frontend/utils/format.js";

type Server = NonNullable<SessionInfo["servers"]>[number];

const now = new Date(2026, 9, 17, 16).getTime();
const session = (
	id: string,
	extra: Partial<SessionInfo> = {},
): SessionInfo => ({
	id,
	title: id,
	status: "idle",
	projectSlug: "test",
	accountId: null,
	...extra,
});
const servers = (count: number) =>
	Array.from({ length: count }, (_, port) => ({ port }) as Server);
const a = session("a");
const b = session("b");

/** Answers every rpc, rejecting calls for the listed session ids. */
function answer(failing: string[] = []) {
	transport.rpc.mockImplementation(
		async (_tag: string, { sessionId }: { sessionId: string }) => {
			if (failing.includes(sessionId)) throw new Error(`${sessionId} failed`);
		},
	);
}

const calls = () =>
	transport.rpc.mock.calls.map(([tag, input]) => [tag, input]);

/** Settle microtasks until `done` holds. */
async function until(done: () => boolean) {
	for (let i = 0; i < 20 && !done(); i++) await Promise.resolve();
}

const lastToast = () => uiState.toasts.at(-1);

async function undo() {
	transport.rpc.mockClear();
	transport.refresh.mockClear();
	lastToast()?.actions[0]?.run?.();
	await until(() => transport.refresh.mock.calls.length > 0);
	await Promise.resolve();
}

function selection(eligible: SessionInfo[], selectedCount = eligible.length) {
	return { eligible, selectedCount, oncomplete: vi.fn() };
}

afterEach(() => {
	resolveConfirm(false);
	uiState.toasts = [];
	transport.rpc.mockReset();
	transport.refresh.mockReset();
});

describe("runBulkChange settle confirmation", () => {
	it("lists the sessions and only the move consequence for plain sessions", async () => {
		answer();
		const picked = selection([a, session("c", { title: "" })]);
		const run = runBulkChange("settle", picked, true);
		await until(() => uiState.confirmDialog !== null);
		expect(uiState.confirmDialog).toMatchObject({
			title: "Settle 2 sessions?",
			itemTitles: ["a", "New Session"],
			consequences: [{ kind: "move", text: "They move to Settled." }],
			actionLabel: "Settle 2",
		});
		resolveConfirm(true);
		await run;
		expect(calls()).toEqual([
			[
				"SetSessionSettled",
				{ sessionId: "a", originId: "client", settled: true },
			],
			[
				"SetSessionSettled",
				{ sessionId: "c", originId: "client", settled: true },
			],
		]);
		expect(picked.oncomplete).toHaveBeenCalledOnce();
		expect(transport.refresh).toHaveBeenCalledOnce();
		expect(lastToast()?.title).toBe("Settled 2 sessions");
	});

	it("counts servers and flags worktrees from git or the workspace", async () => {
		answer();
		const run = runBulkChange(
			"settle",
			selection([
				session("s1", { servers: servers(2) }),
				session("s2", {
					servers: servers(1),
					git: { worktree: "/wt" } as SessionInfo["git"],
				}),
				session("s3", { servers: [] }),
			]),
			true,
		);
		await until(() => uiState.confirmDialog !== null);
		expect(uiState.confirmDialog?.consequences).toEqual([
			{ kind: "move", text: "They move to Settled." },
			{ kind: "servers", text: "Stops 3 servers in 2 sessions." },
			{
				kind: "worktree",
				text: "Their worktrees can be removed once merged and clean. Branches are kept.",
			},
		]);
		resolveConfirm(false);
		await run;
	});

	it("flags workspace worktrees, and not an empty workspace", async () => {
		answer();
		const workspace = (worktrees: Record<string, string>) =>
			({ worktrees }) as unknown as SessionInfo["workspace"];
		const run = runBulkChange(
			"settle",
			selection([
				session("w0", { workspace: workspace({}) }),
				session("w1", { workspace: workspace({ "/repo": "/wt" }) }),
			]),
			true,
		);
		await until(() => uiState.confirmDialog !== null);
		expect(
			uiState.confirmDialog?.consequences?.map(({ kind }) => kind),
		).toEqual(["move", "worktree"]);
		resolveConfirm(false);
		await run;
		const empty = runBulkChange(
			"settle",
			selection([
				session("w2", { workspace: workspace({}) }),
				session("w3", { workspace: null }),
			]),
			true,
		);
		await until(() => uiState.confirmDialog !== null);
		expect(
			uiState.confirmDialog?.consequences?.map(({ kind }) => kind),
		).toEqual(["move"]);
		resolveConfirm(false);
		await empty;
	});

	it("writes nothing when declined", async () => {
		answer();
		const picked = selection([a]);
		const run = runBulkChange("settle", picked, true);
		await until(() => uiState.confirmDialog !== null);
		resolveConfirm(false);
		await run;
		expect(transport.rpc).not.toHaveBeenCalled();
		expect(picked.oncomplete).not.toHaveBeenCalled();
		expect(uiState.toasts).toEqual([]);
	});
});

describe("runBulkChange writes and toasts", () => {
	it.each([
		[
			"settle",
			false,
			"SetSessionSettled",
			{ settled: false },
			"Settled 2 sessions",
		],
		["pin", true, "SetSessionPinned", { pinned: true }, "Pinned 2 sessions"],
		[
			"pin",
			false,
			"SetSessionPinned",
			{ pinned: false },
			"Unpinned 2 sessions",
		],
		["unread", true, "MarkSessionUnread", {}, "Marked 2 sessions unread"],
		["unread", false, "MarkSessionRead", {}, "Marked 2 sessions read"],
	] as const)("%s on=%s writes %s without asking", async (kind, on, tag, extra, title) => {
		answer();
		await runBulkChange(kind, selection([a, b]), on);
		expect(uiState.confirmDialog).toBeNull();
		expect(calls()).toEqual([
			[tag, { sessionId: "a", originId: "client", ...extra }],
			[tag, { sessionId: "b", originId: "client", ...extra }],
		]);
		expect(lastToast()).toMatchObject({ title, duration: 5000 });
		expect(lastToast()?.actions.map(({ label }) => label)).toEqual(["Undo"]);
	});

	it.each([
		[[a], 1, [], "Pinned 1 session"],
		[[a, b], 3, [], "Pinned 2 sessions, 1 skipped"],
		[[a, b], 2, ["b"], "Pinned 1 of 2 sessions"],
		[[a, b], 2, ["a", "b"], "Pinned 0 of 2 sessions"],
		[[a], 1, ["a"], "Pinned 0 of 1 session"],
	])("reports partial and skipped counts: %#", async (eligible, selected, failing, title) => {
		answer(failing);
		await runBulkChange("pin", selection(eligible, selected), true);
		expect(lastToast()?.title).toBe(title);
	});

	it("offers no Undo when nothing changed", async () => {
		answer(["a"]);
		await runBulkChange("unread", selection([a]), true);
		expect(lastToast()).toMatchObject({
			title: "Marked 0 of 1 session unread",
			actions: [],
		});
	});

	it("undoes only the sessions that changed, then refreshes", async () => {
		answer(["b"]);
		await runBulkChange("unread", selection([a, b]), true);
		answer();
		await undo();
		expect(calls()).toEqual([
			["MarkSessionRead", { sessionId: "a", originId: "client" }],
		]);
		expect(transport.refresh).toHaveBeenCalledOnce();
		expect(lastToast()?.title).toBe("Marked 1 of 2 sessions unread");
	});

	it.each([
		[
			"change",
			(picked: ReturnType<typeof selection>) =>
				runBulkChange("pin", picked, true),
		],
		[
			"snooze",
			(picked: ReturnType<typeof selection>) =>
				runBulkSnooze(picked, null, now),
		],
	])("%s refreshes and completes only once every write settles, as does its undo", async (_, start) => {
		const pending: (() => void)[] = [];
		transport.rpc.mockImplementation(
			() => new Promise<void>((resolve) => pending.push(resolve)),
		);
		const picked = selection([a, b]);
		const run = start(picked);
		await until(() => pending.length === 2);
		pending[0]?.();
		await until(() => false);
		expect(transport.refresh).not.toHaveBeenCalled();
		expect(picked.oncomplete).not.toHaveBeenCalled();
		pending[1]?.();
		await run;
		expect(transport.refresh).toHaveBeenCalledOnce();
		expect(picked.oncomplete).toHaveBeenCalledOnce();

		pending.length = 0;
		transport.refresh.mockClear();
		lastToast()?.actions[0]?.run?.();
		await until(() => pending.length === 2);
		pending[0]?.();
		await until(() => false);
		expect(transport.refresh).not.toHaveBeenCalled();
		pending[1]?.();
		await until(() => transport.refresh.mock.calls.length > 0);
		expect(transport.refresh).toHaveBeenCalledOnce();
	});

	it("toasts when the undo fails", async () => {
		answer();
		await runBulkChange("pin", selection([a, b]), true);
		answer(["b"]);
		await undo();
		expect(calls().map(([, input]) => input)).toEqual([
			{ sessionId: "a", originId: "client", pinned: false },
			{ sessionId: "b", originId: "client", pinned: false },
		]);
		expect(lastToast()).toMatchObject({
			title: "Couldn't undo",
			variant: "error",
		});
	});
});

describe("runBulkSnooze", () => {
	const later = now + 3_600_000;

	it.each([
		[null, " until something happens"],
		[later, ` until ${formatSnoozeTime(later, now)}`],
	])("snoozes each session until %s", async (snoozeUntil, suffix) => {
		answer();
		const picked = selection([a, b], 3);
		await runBulkSnooze(picked, snoozeUntil, now);
		expect(calls()).toEqual([
			[
				"SnoozeSession",
				{ sessionId: "a", originId: "client", until: snoozeUntil },
			],
			[
				"SnoozeSession",
				{ sessionId: "b", originId: "client", until: snoozeUntil },
			],
		]);
		expect(picked.oncomplete).toHaveBeenCalledOnce();
		expect(transport.refresh).toHaveBeenCalledOnce();
		expect(lastToast()?.title).toBe(`Snoozed 2 sessions${suffix}, 1 skipped`);
	});

	it.each([
		[[a], [], "Snoozed 1 session until something happens"],
		[[a, b], ["a"], "Snoozed 1 of 2 sessions until something happens"],
		[[a], ["a"], "Snoozed 0 of 1 session"],
	])("reports partial counts: %#", async (eligible, failing, title) => {
		answer(failing);
		await runBulkSnooze(selection(eligible), null, now);
		expect(lastToast()?.title).toBe(title);
		expect(lastToast()?.actions.length).toBe(
			failing.length === eligible.length ? 0 : 1,
		);
	});

	it("undo restores each session's earlier snooze, or unsnoozes it", async () => {
		const earlier = now + 60_000;
		const snoozed = session("snoozed", {
			snoozedAt: now - 1,
			snoozedUntil: earlier,
		});
		const forever = session("forever", { snoozedAt: now - 1 });
		const woke = session("woke", { snoozedAt: now - 2, snoozedUntil: now - 1 });
		answer(["b"]);
		await runBulkSnooze(selection([snoozed, forever, woke, a, b]), later, now);
		answer();
		await undo();
		expect(calls()).toEqual([
			[
				"SnoozeSession",
				{ sessionId: "snoozed", originId: "client", until: earlier },
			],
			[
				"SnoozeSession",
				{ sessionId: "forever", originId: "client", until: null },
			],
			["UnsnoozeSession", { sessionId: "woke", originId: "client" }],
			["UnsnoozeSession", { sessionId: "a", originId: "client" }],
		]);
		expect(transport.refresh).toHaveBeenCalledOnce();
	});

	it("toasts when the undo fails", async () => {
		answer();
		await runBulkSnooze(selection([a]), null, now);
		answer(["a"]);
		await undo();
		expect(lastToast()).toMatchObject({
			title: "Couldn't undo",
			variant: "error",
		});
	});
});
