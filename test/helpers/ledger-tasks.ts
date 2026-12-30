import type { SessionActivity } from "../../src/lib/domain/daemon/Services/session-activity.js";
import { canonicalEvent } from "../../src/lib/persistence/events.js";
import type { BackgroundTaskTransition } from "../../src/lib/provider/claude/claude-event-translator.js";
import { ledgerTask } from "../../src/lib/provider/run-ledger/run-ledger-model.js";

type Snapshot = Extract<BackgroundTaskTransition, { kind: "snapshot" }>;
/** `firstSeenAt` is when the task's run opened; without one, when it is published. */
type Transition =
	| Exclude<BackgroundTaskTransition, Snapshot>
	| (Omit<Snapshot, "tasks"> & {
			readonly tasks: readonly (Snapshot["tasks"][number] & {
				readonly firstSeenAt?: number;
			})[];
	  });

/**
 * Publishes what the Run Ledger's arm would after folding this Claude transition: a snapshot's
 * tasks as open background Task Runs, each in its own run, and an end as none.
 */
export const publishLedgerTasks = (
	background: SessionActivity["background"],
	transition: Transition,
	at = Date.now(),
): boolean => {
	const tasks = transition.kind === "snapshot" ? transition.tasks : [];
	const snapshot = tasks.map(({ id, type, ...display }) => ({
		key: { taskId: id, runId: `${id}-run` },
		taskType: type,
		ambient: false,
		...display,
	}));
	const listed = snapshot.map(ledgerTask);
	return background.publish(
		transition.sessionId,
		tasks.length === 0
			? { tag: "none" }
			: {
					tag: "live",
					label: `${transition.sessionId}-runner:1`,
					tasks: listed,
				},
		{
			taskRuns: listed.map(
				({ class: _class, subagentType: _subagentType, ...run }, index) => ({
					...run,
					state: "open",
					checking: false,
					paused: false,
					pausedMs: 0,
					backgrounded: true,
					openedAt: snapshot[index]?.firstSeenAt ?? at,
				}),
			),
		},
	);
};

/** Publishes what the arm would for a session whose user turn is running: an active input Run. */
export const publishRun = (
	background: SessionActivity["background"],
	sessionId: string,
): boolean =>
	background.publish(
		sessionId,
		{ tag: "none" },
		{
			active: {
				runId: `${sessionId}-run`,
				inputs: [],
				origin: "input",
				tag: "Running",
			},
		},
	);

/**
 * The events that leave the Run Ledger holding an active Run for `sessionId` once committed
 * (admitted, sent, requested): what a busy row stood for before 82tn.32.30.
 */
export const activeRunEvents = (sessionId: string, inputId = "ledger-u1") => [
	canonicalEvent("input.admitted", sessionId, {
		sessionId,
		inputId,
		delivery: "queue",
		request: { text: "hi", images: [] },
	}),
	canonicalEvent("input.sent", sessionId, { sessionId, inputId }),
	canonicalEvent(
		"run.requested",
		sessionId,
		{ runId: `${inputId}-run`, inputId },
		{ metadata: { runId: `${inputId}-run` } },
	),
];
