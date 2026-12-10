import { Schema } from "effect";
import { tick } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { DeleteNeedsConfirm } from "../../../contracts/ws-rpc.js";
import {
	type BackgroundTask,
	backgroundTaskText,
} from "../../../shared-types.js";
import { getAvailableInstances } from "../../stores/discovery.svelte.js";
import { instanceState } from "../../stores/instance.svelte.js";
import { reveal } from "../../stores/reveal.svelte.js";
import { selection } from "../../stores/selection.svelte.js";
import {
	findSession,
	rootBackgroundTasks,
	runtimeRoot,
	sessionState,
} from "../../stores/session.svelte.js";
import { sessionViewState } from "../../stores/session-view.svelte.js";
import { confirm } from "../../stores/ui.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import type { SessionInfo } from "../../types.js";
import { taskKind } from "../../utils/task-kinds.js";
import { taskStopIds } from "../../utils/task-tree.js";

/** Whether the header's background-task pull-down is open. One per page, like goalDetails. */
export const tasksPanel = $state({ open: false });

/** A task that can be opened: its Child Session is what the drawer or phone view shows. */
export type OpenedTask = { id: string; sessionId: string; description: string };

/** The desktop task drawer's selected task. It holds the Child Session itself,
 *  so a task that finishes while open stays readable after it leaves the list. */
export const taskDrawer = $state<{ task: OpenedTask | null }>({ task: null });

/** Keep each phone drill-in's origin until it returns, including nested agents. */
const taskReturns: {
	parentId: string;
	childId: string;
	step: Parameters<typeof reveal>[0] | undefined;
}[] = [];

/** Shells have no Child Session (conduit-test-i7fy.9); every other task drills in once it has one. */
export function taskChildSession(task: BackgroundTask): string | undefined {
	return task.type === "local_bash" ? undefined : task.childSessionId;
}

/** Open a task: in the drawer beside the transcript on desktop, as the
 *  full-screen Child Session on phones, remembering where to come back to. */
export function openTask(
	task: OpenedTask,
	step?: Parameters<typeof reveal>[0],
): void {
	tasksPanel.open = false;
	if (!sessionViewState.compact) {
		taskDrawer.task = task;
		return;
	}
	const parentId = sessionState.currentId;
	if (taskReturns.at(-1)?.childId !== parentId) taskReturns.length = 0;
	if (parentId) taskReturns.push({ parentId, childId: task.sessionId, step });
	selection.open(task.sessionId);
}

/** Back from a task opened on a phone, to the pull-down or launching step it
 *  was opened from. False when the open session was not opened from a task. */
export function returnFromTask(): boolean {
	const back = taskReturns.pop();
	if (!back || back.childId !== sessionState.currentId) {
		taskReturns.length = 0;
		return false;
	}
	selection.open(back.parentId);
	// The header closes its pull-downs as the session changes; reopen after.
	void tick().then(() => {
		if (sessionState.currentId !== back.parentId) return;
		if (back.step) void reveal(back.step);
		else tasksPanel.open = rootBackgroundTasks(back.parentId).length > 0;
	});
	return true;
}

/**
 * Tasks in list order with each nested task right under the agent that started
 * it, one level deeper. A task whose parent is off the list stands on its own.
 */
export function nestTasks(
	tasks: readonly BackgroundTask[],
): { task: BackgroundTask; depth: number }[] {
	const listed = new Set(tasks.map((task) => task.id));
	const placed = new Set<string>();
	const nested: { task: BackgroundTask; depth: number }[] = [];
	const place = (task: BackgroundTask, depth: number): void => {
		if (placed.has(task.id)) return;
		placed.add(task.id);
		nested.push({ task, depth });
		for (const child of tasks) {
			if (child.parentTaskId === task.id) place(child, depth + 1);
		}
	};
	for (const task of tasks) {
		if (!task.parentTaskId || !listed.has(task.parentTaskId)) place(task, 0);
	}
	// A parent cycle has no root; still list every task once.
	for (const task of tasks) place(task, 0);
	return nested;
}

/** Whether the session's provider can stop one task. Its root's runtime holds the tasks. */
export function canStopTasks(sessionId: string | null | undefined): boolean {
	const accountId = sessionId
		? findSession(runtimeRoot(sessionId).id)?.accountId
		: undefined;
	const instance = getAvailableInstances().find(
		(candidate) => candidate.id === accountId,
	);
	return (
		(instance?.capabilities?.supportsTaskStop ??
			instanceState.providerCapabilities[instance?.driver ?? ""]
				?.supportsTaskStop) === true
	);
}

/**
 * The task ids a Stop was sent for. Every Stop button shows its task as stopping while its id is
 * here. The row leaves when a snapshot drops it; an id leaves on a refused request, or after
 * STOP_PENDING_MS, since a stop the provider fails is only a timeline notice.
 */
export const stoppingTasks = new SvelteSet<string>();

const STOP_PENDING_MS = 10_000;

/** The tasks a Stop names: the task's live subtree, or "all" without a task. An id the list no
 *  longer shows is still sent, so the server says it has finished. */
function stopTarget(
	listed: readonly BackgroundTask[],
	taskId: string | undefined,
): "all" | [string, ...string[]] {
	if (taskId === undefined) return "all";
	const [first = taskId, ...rest] = taskStopIds(listed, taskId);
	return [first, ...rest];
}

function clearStopping(ids: readonly string[]): void {
	for (const id of ids) stoppingTasks.delete(id);
}

/**
 * Stop tasks (CONTRACT.md 8.4): the selected task's live subtree, or "all", which the server reads
 * from its own latest snapshot. Rows leave only when the provider's next snapshot drops them; a
 * rejection shows the server's reason, and a stop the provider fails arrives as a timeline notice.
 * A Child Session's tasks belong to its root's runtime, so the stop goes there.
 */
export async function stopBackgroundTasks(
	sessionId: string | null,
	taskId?: string,
): Promise<void> {
	if (!sessionId) return;
	const root = runtimeRoot(sessionId);
	const listed = root.row?.backgroundTasks ?? [];
	const tasks = stopTarget(listed, taskId);
	const ids = tasks === "all" ? listed.map((task) => task.id) : tasks;
	for (const id of ids) stoppingTasks.add(id);
	try {
		await rpc("StopTasks", { sessionId: root.id, tasks });
		// A row that outlives the window offers Stop again; sending it twice is harmless.
		setTimeout(() => clearStopping(ids), STOP_PENDING_MS);
	} catch (error) {
		clearStopping(ids);
		toastFailure(
			taskId
				? "Failed to stop background task"
				: "Failed to stop background tasks",
		)(error);
	}
}

/** Resolves true once the session's ask names another snapshot entry (or ends), false after `ms`. */
const askMoved = (sessionId: string, entry: number, ms: number) =>
	new Promise<boolean>((resolve) => {
		const stop = $effect.root(() => {
			$effect(() => {
				if (findSession(sessionId)?.stopConfirm?.snapshotEntry === entry)
					return;
				settle(true);
			});
		});
		const timer = setTimeout(() => settle(false), ms);
		function settle(moved: boolean) {
			clearTimeout(timer);
			queueMicrotask(stop);
			resolve(moved);
		}
	});

/** 8.4: the ask before a step ends background tasks; no list means the state is unknown. */
const endAsk = (
	step: "Stopping now" | "Closing" | "Deleting",
	tasks: readonly BackgroundTask[] | undefined,
) =>
	tasks
		? `${step} will end: ${tasks.map((task) => backgroundTaskText({ ...task, kind: taskKind(task).label })).join(", ")}. Continue?`
		: `Background state unknown. ${step} may end background work. Continue?`;

/** One delete ask at a time: a second confirm() replaces the open dialog, which then never settles. */
let deleteAsks: Promise<boolean> = Promise.resolve(true);

/** Queue the delete ask behind any open one, naming the row's tasks as they are when it shows. */
function askToDelete(sessionId: string): Promise<boolean> {
	const ask = deleteAsks.then(() => {
		const row = findSession(sessionId);
		return confirm(
			endAsk(
				"Deleting",
				row?.tasksChecking || !row?.backgroundTasks?.length
					? undefined
					: row.backgroundTasks,
			),
			"Delete",
		);
	});
	deleteAsks = ask;
	return ask;
}

/**
 * Delete a session (CONTRACT.md 8.4, 2870-2899). The row goes away, so the ask comes before the
 * step is sent: while tasks are live or unknown the server refuses with the latest snapshot entry,
 * the same ask shows the row's tasks, and the resend carries that entry. A newer snapshot refuses
 * again with its own entry, so the ask comes again. Resolves undefined when the ask is dismissed;
 * nothing is sent then (the gate itself has no cancel).
 */
export async function deleteAsking(
	target: Omit<Parameters<typeof rpc<"DeleteSession">>[1], "_tag">,
): Promise<Awaited<ReturnType<typeof rpc<"DeleteSession">>> | undefined> {
	for (let entry: number | undefined; ; ) {
		try {
			return await rpc(
				"DeleteSession",
				entry === undefined ? target : { ...target, confirm: entry },
			);
		} catch (error) {
			if (!Schema.is(DeleteNeedsConfirm)(error)) throw error;
			if (!(await askToDelete(target.sessionId))) return undefined;
			entry = error.snapshotEntry;
		}
	}
}

/** A held close (a refresh, 2897) confirms through the same gate; cancelling leaves it held. */
function confirmEscalation(
	ask: NonNullable<SessionInfo["stopConfirm"]>,
): Promise<boolean> {
	const closing = ask.step === "end_session";
	return confirm(
		endAsk(closing ? "Closing" : "Stopping now", ask.tasks),
		closing ? "Close now" : "Stop now",
	);
}

/**
 * Confirm a stuck Stop (CONTRACT.md 8.4, 2873-2877): ask with the tasks closing would end, then
 * send the snapshot entry the ask showed. A newer snapshot refuses it (D45, 2886-2890), so the
 * ask comes again with the current list; cancelling leaves the Stop waiting.
 */
export async function confirmStuckStop(sessionId: string): Promise<void> {
	for (;;) {
		const ask = findSession(sessionId)?.stopConfirm;
		if (!ask) return;
		if (!(await confirmEscalation(ask))) return;
		try {
			await rpc("ConfirmEscalation", {
				sessionId,
				snapshotEntry: ask.snapshotEntry,
			});
			return;
		} catch (error) {
			// The refusal can reach the page before the row naming the newer snapshot.
			if (!(await askMoved(sessionId, ask.snapshotEntry, 2_000)))
				return toastFailure("Failed to stop")(error);
		}
	}
}

/** Withdraw the send a held close waits on: the process and its tasks stay, the message returns to the composer. */
export async function keepTasks(sessionId: string): Promise<void> {
	await rpc("DismissEscalation", { sessionId }).catch(
		toastFailure("Could not keep the tasks"),
	);
}

/** Compact age: 40s, 6m, 1h 5m. The SDK gives no start time, so this counts from when conduit first saw the task. */
export function taskAge(
	task: Pick<BackgroundTask, "firstSeenAt">,
	now: number,
): string {
	const seconds = Math.max(0, Math.floor((now - task.firstSeenAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const rest = minutes % 60;
	return `${Math.floor(minutes / 60)}h${rest ? ` ${rest}m` : ""}`;
}

/** A clock for ages that ticks every second while there are tasks. */
export function taskClock(tasks: () => readonly BackgroundTask[]): {
	readonly now: number;
} {
	let now = $state(Date.now());
	$effect(() => {
		if (tasks().length === 0) return;
		now = Date.now();
		const timer = setInterval(() => {
			now = Date.now();
		}, 1_000);
		return () => clearInterval(timer);
	});
	return {
		get now() {
			return now;
		},
	};
}
