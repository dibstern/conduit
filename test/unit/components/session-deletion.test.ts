import { afterEach, describe, expect, it, vi } from "vitest";

type Inspection = {
	worktrees: {
		folder: string;
		path: string;
		reasons: string[];
		inUse: boolean;
	}[];
	removeWorktrees: boolean;
	onDelete: "ask" | "remove";
};

const transport = vi.hoisted(() => ({
	inspections: new Map<string, Inspection | Promise<Inspection>>(),
	rpc: vi.fn(),
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: transport.rpc,
}));

import { confirmSessionDeletion } from "../../../src/lib/frontend/components/session/session-deletion.js";
import {
	resolveConfirm,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";

const worktree = (path: string) => ({
	folder: "/repo",
	path,
	reasons: [],
	inUse: false,
});
const none: Inspection = {
	worktrees: [],
	removeWorktrees: true,
	onDelete: "ask",
};

function inspect(byId: Record<string, Inspection | Promise<Inspection>>) {
	transport.inspections = new Map(Object.entries(byId));
	transport.rpc.mockImplementation(
		async (_tag: string, { sessionId }: { sessionId: string }) =>
			transport.inspections.get(sessionId),
	);
}

/** Settle microtasks until the confirm dialog opens. */
async function dialogOpened() {
	for (let i = 0; i < 20 && !uiState.confirmDialog; i++)
		await Promise.resolve();
	return uiState.confirmDialog;
}

afterEach(() => {
	resolveConfirm(false);
	transport.rpc.mockReset();
});

describe("confirmSessionDeletion", () => {
	it("returns the targets unchanged when no session has a worktree", async () => {
		inspect({ a: none, b: none });
		const deleting = confirmSessionDeletion(
			[{ sessionId: "a" }, { sessionId: "b", originId: "o" }],
			"Delete two?",
		);
		const dialog = await dialogOpened();
		expect(dialog?.text).toBe("Delete two?");
		expect(dialog?.actionLabel).toBe("Delete");
		expect(dialog?.worktreeChoice).toBeUndefined();
		resolveConfirm(true);
		await expect(deleting).resolves.toStrictEqual([
			{ sessionId: "a" },
			{ sessionId: "b", originId: "o" },
		]);
		expect(transport.rpc).toHaveBeenCalledWith("InspectSessionWorktrees", {
			sessionId: "a",
		});
	});

	it("returns null when the user declines", async () => {
		inspect({ a: none });
		const deleting = confirmSessionDeletion([{ sessionId: "a" }], "Delete?");
		await dialogOpened();
		resolveConfirm(false);
		await expect(deleting).resolves.toBeNull();
	});

	it("passes the return-focus target to the dialog", async () => {
		inspect({ a: none });
		const returnFocus = () => null;
		const deleting = confirmSessionDeletion(
			[{ sessionId: "a" }],
			"Delete?",
			returnFocus,
		);
		expect((await dialogOpened())?.returnFocus).toBe(returnFocus);
		resolveConfirm(false);
		await deleting;
	});

	it("offers the asked worktrees and applies the user's choice to them only", async () => {
		inspect({
			ask: {
				worktrees: [worktree("/w/ask")],
				removeWorktrees: true,
				onDelete: "ask",
			},
			auto: {
				worktrees: [worktree("/w/auto")],
				removeWorktrees: true,
				onDelete: "remove",
			},
			bare: none,
		});
		const deleting = confirmSessionDeletion(
			[{ sessionId: "ask" }, { sessionId: "auto" }, { sessionId: "bare" }],
			"Delete three?",
		);
		const choice = (await dialogOpened())?.worktreeChoice;
		expect(choice?.worktrees).toEqual([worktree("/w/ask")]);
		expect(choice?.removeWorktrees).toBe(true);
		choice?.onchange?.(false);
		resolveConfirm(true);
		await expect(deleting).resolves.toStrictEqual([
			{ sessionId: "ask", removeWorktrees: false },
			{ sessionId: "auto", removeWorktrees: false },
			{ sessionId: "bare" },
		]);
	});

	it("removes only asked worktrees when the user keeps removal checked", async () => {
		inspect({
			ask: {
				worktrees: [worktree("/w/ask")],
				removeWorktrees: true,
				onDelete: "ask",
			},
			auto: {
				worktrees: [worktree("/w/auto")],
				removeWorktrees: true,
				onDelete: "remove",
			},
		});
		const deleting = confirmSessionDeletion(
			[{ sessionId: "ask" }, { sessionId: "auto" }],
			"Delete?",
		);
		expect((await dialogOpened())?.worktreeChoice?.removeWorktrees).toBe(true);
		resolveConfirm(true);
		await expect(deleting).resolves.toStrictEqual([
			{ sessionId: "ask", removeWorktrees: true },
			{ sessionId: "auto", removeWorktrees: false },
		]);
	});

	it("defaults to keeping worktrees when any asked session keeps its own", async () => {
		inspect({
			keep: {
				worktrees: [worktree("/w/keep")],
				removeWorktrees: false,
				onDelete: "ask",
			},
			drop: {
				worktrees: [worktree("/w/drop")],
				removeWorktrees: true,
				onDelete: "ask",
			},
			// No worktrees, so its own flag does not count.
			empty: { worktrees: [], removeWorktrees: false, onDelete: "ask" },
		});
		const deleting = confirmSessionDeletion(
			[{ sessionId: "keep" }, { sessionId: "drop" }],
			"Delete?",
		);
		expect((await dialogOpened())?.worktreeChoice?.removeWorktrees).toBe(false);
		resolveConfirm(false);
		await deleting;

		const second = confirmSessionDeletion(
			[{ sessionId: "drop" }, { sessionId: "empty" }],
			"Delete?",
		);
		expect((await dialogOpened())?.worktreeChoice?.removeWorktrees).toBe(true);
		resolveConfirm(false);
		await second;
	});

	it("ignores a second request while one is pending, then accepts the next", async () => {
		inspect({ a: none });
		const first = confirmSessionDeletion([{ sessionId: "a" }], "Delete?");
		await expect(
			confirmSessionDeletion([{ sessionId: "a" }], "Again?"),
		).resolves.toBeNull();
		expect(transport.rpc).toHaveBeenCalledTimes(1);
		await dialogOpened();
		resolveConfirm(false);
		await first;

		const next = confirmSessionDeletion([{ sessionId: "a" }], "Next?");
		expect((await dialogOpened())?.text).toBe("Next?");
		resolveConfirm(false);
		await next;
	});

	it("returns null when another dialog opened during inspection", async () => {
		let finish: (inspection: Inspection) => void = () => {};
		inspect({ a: new Promise<Inspection>((resolve) => (finish = resolve)) });
		const deleting = confirmSessionDeletion([{ sessionId: "a" }], "Delete?");
		const other = new Promise<boolean>((resolve) => {
			uiState.confirmDialog = { text: "Other", actionLabel: "OK", resolve };
		});
		finish(none);
		await expect(deleting).resolves.toBeNull();
		expect(uiState.confirmDialog?.text).toBe("Other");
		resolveConfirm(true);
		await expect(other).resolves.toBe(true);
	});

	it("accepts a new request after inspection fails", async () => {
		transport.rpc.mockRejectedValueOnce(new Error("offline"));
		await expect(
			confirmSessionDeletion([{ sessionId: "a" }], "Delete?"),
		).rejects.toThrow("offline");
		inspect({ a: none });
		const next = confirmSessionDeletion([{ sessionId: "a" }], "Next?");
		expect((await dialogOpened())?.text).toBe("Next?");
		resolveConfirm(false);
		await next;
	});
});
