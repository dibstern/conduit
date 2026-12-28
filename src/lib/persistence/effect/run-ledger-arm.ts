/**
 * The Run Ledger's arm (CONTRACT.md 3.1, 3.9, 3.12, D58): one projector in main's write. It folds
 * each event it reads into its session's ledger through the pure decider, commits the decision
 * through the store (run-ledger-store.ts), and inserts the three effects decide issues (probe,
 * stop_task, cancel_request) keyed by the partial unique index, never while replaying. It owns no
 * transaction, fiber or event append: the write that projects the event commits the fold.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import {
	getProviderDriver,
	isKnownDriverKind,
} from "../../contracts/provider-instance.js";
import type {
	CanonicalEvent,
	CanonicalEventType,
	EventPayloadMap,
	InputRequest,
	LiveEventType,
} from "../../contracts/stored-event.js";
import { ENV } from "../../env.js";
import { inputIdFromOpenCodeMessageId } from "../../provider/opencode/opencode-input-message-id.js";
import {
	decide,
	endSessionStep,
	fenceHolds,
	type SessionLedgerState,
	viewLedger,
} from "../../provider/run-ledger/run-ledger-decider.js";
import type {
	DecideContext,
	Decision,
	LedgerCommand,
	LedgerView,
	ProviderKind,
	QuietTool,
	RunEffect,
	SendToken,
	Silence,
	TaskKey,
} from "../../provider/run-ledger/run-ledger-model.js";
import { sendToken } from "../../provider/runner/runner-protocol.js";
import { backgroundTaskText } from "../../shared-types.js";
import { canonicalEvent, type StoredEvent } from "../events.js";
import { sealHistoryNode } from "./history-graph.js";
import { queuePendingWrite } from "./pending-writes.js";
import type {
	EffectProjector,
	ProjectionContext,
	ProjectionTouch,
} from "./projectors-effect.js";
import {
	mergeTouches,
	runTerminalStatus,
	stampMessage,
} from "./projectors-effect.js";
import {
	commitLedger,
	createLedgerSession,
	type Ledger,
	loadLedger,
} from "./run-ledger-store.js";
import { stampSessionVersions } from "./session-version.js";
import { endToolCalls } from "./tool-call-end.js";
import { quietTools, TASK_SUBAGENT_SQL, taskChain } from "./tool-row-run.js";
import { writeTranscriptNotice } from "./transcript-notice.js";

/**
 * settleMs is 3.7's settle window. probeMs and nativeCommandMs: the contract names no value
 * (CONTRACT.md 3.7 "issue + max(probeMs, backoff(n))"); probeMs at the 30 s backoff cap makes a
 * probe's deadline its issue + probeMs (gap, reported).
 */
export const RUN_LEDGER_POLICY: DecideContext["policy"] = {
	settleMs: 7000,
	probeMs:
		process.env["NODE_ENV"] === "test"
			? Number(process.env["CONDUIT_TEST_RUN_LEDGER_PROBE_MS"] ?? 30_000)
			: 30_000,
	nativeCommandMs:
		process.env["NODE_ENV"] === "test"
			? Number(
					process.env["CONDUIT_TEST_RUN_LEDGER_NATIVE_COMMAND_MS"] ?? 60_000,
				)
			: 60_000,
	silence: {
		modelMs: 120_000,
		toolMs: 1_800_000,
		dormantMs: 1_800_000,
		lateMs: 60_000,
	},
	permissionMs: ENV.permissionTimeoutMs,
};

/**
 * D64: the stored events that show a run is working. The latest createdAt before an alarm, across
 * the session and its subagents (5dwwx.5), is its silence reading. While a model notice is
 * outstanding, one no other command folds is folded as `activity`, to withdraw it (5dwwx.32.2).
 */
const ACTIVITY_TYPES = [
	"message.created",
	"message.snapshot",
	"text.delta",
	"text.surfaced",
	"thinking.start",
	"thinking.delta",
	"thinking.end",
	"tool.started",
	"tool.running",
	"tool.completed",
	"file.attached",
	"message.completed",
	"session.compaction",
	"provider.alive",
] as const satisfies readonly LiveEventType[];

/** The three effect types decide issues (3.12); every other outbox type is main's. */
export const LEDGER_EFFECT_TYPES = [
	"probe",
	"stop_task",
	"cancel_request",
] as const;

/**
 * The reactors' wakes for a committed ledger effect insert, keyed by the store's client (3.12 "a
 * wake after the commit that inserts one"). Each reactor on the client registers one; the arm's insert queues a
 * pending write whose committed callback calls it after COMMIT, so a rolled-back insert wakes
 * nothing until a later commit lands it.
 */
export const ledgerEffectWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<() => void>
>();
const wakeKey = Symbol("run-ledger-effect-wake");
/** The reactors' wakes for the commit that releases a fence, so a held start is claimed (2.1 row 202). */
export const ledgerFenceWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<() => void>
>();
const fenceWakeKey = Symbol("run-ledger-fence-wake");
/** The alarm schedulers' wakes for a committed change of a session row's alarm_at (3.7). */
export const ledgerAlarmWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<() => void>
>();
const alarmWakeKey = Symbol("run-ledger-alarm-wake");
/** The schedulers' wakes for a committed change of a session's interactions view (3.10). */
export const ledgerResolutionWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<() => void>
>();
const resolutionWakeKey = Symbol("run-ledger-resolution-wake");
/** SessionActivity's wakes for a committed change of a session's native command view (8.5). */
export const ledgerNativeCommandsWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<(sessionId: string, commands: LedgerView["nativeCommands"]) => void>
>();
type TasksSnapshot = {
	readonly tasks: EventPayloadMap["evidence.tasks_snapshot"]["tasks"];
	readonly at: number;
};
/**
 * What SessionActivity reads beyond tasks (8.1): the active Run, input or wake, Servers, the
 * pending confirm's snapshot entry (8.4) and the Task Runs (8.3).
 */
const activityOf = (view: LedgerView) =>
	JSON.stringify([
		view.tasks,
		view.active?.origin,
		view.active?.origin === "wake" ? view.active.wakeTask : undefined,
		[...(view.servers?.values() ?? [])],
		view.pendingConfirm?.snapshotEntry,
		view.taskRuns,
	]);
/**
 * SessionActivity's wakes for a committed change of a session's tasks view, active Run, Servers or
 * pending confirm (8.1 "a read-only view"), with that view (8.4: callers copy the confirm's snapshot
 * entry, never compute it) and, for a snapshot, its tasks with their display and
 * its time.
 */
export const ledgerTasksWakes = new WeakMap<
	SqlClient.SqlClient,
	Set<
		(
			sessionId: string,
			tasks: LedgerView["tasks"],
			snapshot: TasksSnapshot | undefined,
			ledger: Pick<
				LedgerView,
				"active" | "servers" | "pendingConfirm" | "taskRuns"
			>,
		) => void
	>
>();
/** Calls each registered wake after the commit that lands this write, never on a rollback. */
const wakeAfterCommit = (
	sql: SqlClient.SqlClient,
	key: symbol,
	wakes: WeakMap<SqlClient.SqlClient, Set<() => void>>,
) =>
	queuePendingWrite(sql, key, {
		apply: Effect.void,
		committed: () => {
			for (const wake of wakes.get(sql) ?? []) wake();
		},
	});
/** Wakes the scheduler's fibers whose input a commit moved: a row's alarm, or its interactions (3.10). */
const wakeScheduler = (
	sql: SqlClient.SqlClient,
	[alarmBefore, alarmAfter]: readonly [unknown, unknown],
	[interactionsBefore, interactionsAfter]: readonly [unknown, unknown],
) => {
	if (alarmBefore !== alarmAfter)
		wakeAfterCommit(sql, alarmWakeKey, ledgerAlarmWakes);
	if (JSON.stringify(interactionsBefore) !== JSON.stringify(interactionsAfter))
		wakeAfterCommit(sql, resolutionWakeKey, ledgerResolutionWakes);
};

/** An outbox row a writer ended, as its RETURNING ENDED_ROW_COLUMNS reads it. */
export interface EndedOutboxRow {
	readonly command_id: string;
	readonly session_id: string;
	readonly provider_id: string;
	readonly attempt_count: number;
	readonly status: string;
	readonly error_code: string | null;
	readonly next_attempt_at: number | null;
	readonly updated_at: number;
	readonly token: string | null;
}

/** A ledger effect's row names decide's token (3.4); main's controls name none. */
export const ENDED_ROW_COLUMNS = `command_id, session_id, provider_id, attempt_count, status,
	error_code, next_attempt_at, updated_at, CASE WHEN effect_type IN ('probe', 'stop_task',
	'cancel_request') THEN json_extract(payload_json, '$.token') END AS token`;

/**
 * The effect_outcome a writer appends in the write that ends an outbox row (3.4, 3.12): it names
 * (command_id, attempt_count), n 0 when no claim reached the row. completed reads succeeded,
 * retryable_failed reads retryable at its next_attempt_at with its error_code, and failed or
 * cancelled reads permanent with its error_code.
 */
export const endedRowOutcome = (row: EndedOutboxRow) =>
	canonicalEvent(
		"evidence.effect_outcome",
		row.session_id,
		{
			commandId: row.command_id,
			transmission: row.attempt_count,
			...(row.token === null ? {} : { token: row.token }),
			outcome:
				row.status === "completed"
					? { tag: "succeeded" as const }
					: row.status === "retryable_failed"
						? {
								tag: "retryable" as const,
								// Main's retryable writes set next_attempt_at; NULL is due now.
								retryAt: row.next_attempt_at ?? row.updated_at,
								...(row.error_code === null ? {} : { code: row.error_code }),
							}
						: { tag: "permanent" as const, code: row.error_code ?? row.status },
		},
		{ provider: row.provider_id, createdAt: row.updated_at },
	);

/** Codes whose permanent outcome ends a control row cancelled, not failed: nothing refused it. */
const CANCELLED_CODES = new Set([
	"provider_process_gone",
	"provider_process_unavailable",
	"project_inactive",
]);

/** How a write ends an outbox row's transmission: a retryable end comes due at its retryAt. */
export interface OutboxRowEnd {
	readonly status: "completed" | "retryable_failed" | "failed" | "cancelled";
	readonly code?: string | null | undefined;
	readonly retryAt?: number | undefined;
}

/**
 * 5dwwx.39, .40: the one write that ends an outbox row's transmission, for a control's folded
 * outcome and for each send's settler (run terminal, Turn Settlement, Stop, refusal). It lands
 * only on the row's current transmission while the row is unended, and a retryable lands once per
 * transmission, so a stale or duplicate end writes nothing. A final end still ends a row
 * retryable at its transmission: a refusal ends the command, not a transmission. It reads back
 * whether it wrote. The command's receipt reads its status from this row (COMMAND_RECEIPTS_AS_READ).
 */
export const settleOutboxRow = (
	sql: SqlClient.SqlClient,
	// A send's settler holds its row; a control's outcome names its command, whose open row is one.
	row: { readonly projectId: string; readonly transmission: number } & (
		| { readonly sendSequence: number }
		| { readonly controlId: string }
	),
	end: OutboxRowEnd,
	at: number,
) => {
	const retryable = end.status === "retryable_failed";
	// The statuses are literals so T5-writers reads the targets; a ledger effect's row never
	// comes due on main's retry clock.
	return sql`UPDATE provider_command_outbox SET recorded_status = CASE ${end.status}
			WHEN 'completed' THEN 'completed' WHEN 'retryable_failed' THEN 'retryable_failed'
			WHEN 'failed' THEN 'failed' ELSE 'cancelled' END,
		error_code = ${end.code ?? null},
		next_attempt_at = CASE WHEN effect_type NOT IN ('probe', 'stop_task', 'cancel_request')
			THEN ${end.retryAt ?? null} END,
		payload_json = CASE WHEN ${retryable} OR NOT json_valid(payload_json) THEN payload_json
			ELSE json_remove(payload_json, '$.images') END,
		settled_transmission = ${row.transmission}, updated_at = ${at}
		WHERE project_key = ${row.projectId} AND ${
			"sendSequence" in row
				? sql`request_sequence = ${row.sendSequence} AND effect_type = 'send_turn'`
				: sql`command_id = ${row.controlId} AND effect_type <> 'send_turn'`
		}
			AND attempt_count = ${row.transmission} AND status IN ('pending', 'running', 'retryable_failed', 'held')
			AND (${!retryable} OR settled_transmission IS NULL OR settled_transmission < ${row.transmission})
		RETURNING command_id`.pipe(Effect.map((ended) => ended.length > 0));
};

/**
 * 5dwwx.39, .40: the arm alone writes a control row's outcome, in the write that folds it, and a
 * direct send's delivery_indeterminate marker, which ends nothing. Send rows end by their
 * settlers. The reactor runs it for an event it drops
 * because the session is gone, so no row outlives its session running.
 */
export const writeOutcomeRow = (
	projectId: string,
	event: CanonicalEvent<CanonicalEventType>,
	ctx: { readonly replaying?: boolean } = {},
) =>
	Effect.gen(function* () {
		// 3.1: a replay writes no row; each was written when its event first folded.
		if (ctx.replaying) return;
		const sql = yield* SqlClient.SqlClient;
		if (event.type === "evidence.delivery_indeterminate") {
			yield* sql`UPDATE provider_command_outbox SET error_code = 'delivery_indeterminate'
				WHERE project_key = ${projectId} AND command_id = ${event.data.commandId}
					AND run_id = ${event.data.runId} AND effect_type = 'send_turn' AND status = 'running'`;
			return;
		}
		if (
			event.type !== "evidence.effect_outcome" ||
			event.data.outcome.tag === "delivery_unknown"
		)
			return;
		const { commandId, transmission, outcome } = event.data;
		yield* settleOutboxRow(
			sql,
			{ projectId, controlId: commandId, transmission },
			outcome.tag === "succeeded"
				? { status: "completed" }
				: outcome.tag === "retryable"
					? {
							status: "retryable_failed",
							code: outcome.code,
							retryAt: outcome.retryAt,
						}
					: outcome.tag === "permanent"
						? {
								status: CANCELLED_CODES.has(outcome.code)
									? "cancelled"
									: "failed",
								code: outcome.code,
							}
						: { status: "cancelled" },
			event.createdAt,
		);
	});

/**
 * D64: an alarm's silence reading: the latest activity from the event log that owns when activity
 * happened (the latest time, not the last row: OpenCode's backfill appends older snapshots late),
 * and the open tools from the tool rows that own each tool's progress.
 *
 * A subagent works for its parent (5dwwx.5). Its sessions, the rows whose parent_id leads here
 * (side threads aside), add their activity to the parent's, and an open Task row naming one is
 * quiet since that subagent's latest progress rather than its own last update, which for Claude is
 * a ping while the subagent's tool runs. Neither a ping, on this Task row or a nested one, nor
 * provider.alive is progress. Claude parents a nested subagent to the root, not its launcher, so
 * the row's family progress, credited up its Task rows, counts too (5dwwx.32.1).
 */
const silenceReading = (event: StoredEvent) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		// One row per subagent subtree, keyed by the direct subagent; the session's own under NULL.
		const family = yield* sql<{
			subagent: string | null;
			at: number | null;
			progress: number;
		}>`
			WITH RECURSIVE family(id, subagent) AS (
				SELECT ${event.sessionId}, NULL
				UNION SELECT s.id, COALESCE(f.subagent, s.id) FROM sessions s
					JOIN family f ON s.parent_id = f.id WHERE s.side_thread = 0)
			SELECT f.subagent, MAX(e.created_at) AS at,
				COALESCE(MAX(CASE WHEN e.type = 'provider.alive' OR (e.type = 'tool.running'
					AND EXISTS (SELECT 1 FROM message_parts p WHERE p.id = json_extract(e.data, '$.partId')
						AND ${sql.literal(TASK_SUBAGENT_SQL)} IS NOT NULL))
					THEN NULL ELSE e.created_at END), 0) AS progress
			FROM family f LEFT JOIN events e ON e.session_id = f.id
				AND e.sequence < ${event.sequence} AND e.type IN ${sql.in(ACTIVITY_TYPES)}
			GROUP BY f.subagent`;
		const times = family.flatMap(({ at }) => (at === null ? [] : [at]));
		const progress = new Map(
			family.flatMap(({ subagent, progress }) =>
				subagent === null ? [] : [[subagent, progress] as const],
			),
		);
		const tools = (yield* quietTools(event.sessionId)).map(
			({ subagent, ...tool }): QuietTool =>
				subagent === null
					? tool
					: {
							...tool,
							subagent,
							quietSince: Math.max(
								tool.quietSince,
								progress.get(subagent) ?? 0,
							),
						},
		);
		return {
			reading: {
				...(times.length > 0 ? { lastActivityAt: Math.max(...times) } : {}),
				...(tools.length > 0 ? { tools } : {}),
			},
		};
	});

/** D64 (5dwwx.4): a quiet tool's notice, worded by whether its provider streams tool output. */
const quietToolText = (
	tool: QuietTool,
	now: number,
	output: "streams" | "silent" | "unknown",
) => {
	const ran = Math.floor((now - tool.startedAt) / 60_000);
	const quiet = Math.floor((now - tool.quietSince) / 60_000);
	switch (output) {
		case "streams":
			return `${tool.name} has run ${ran}m with no output for ${quiet}m`;
		case "silent":
			return `${tool.name} has been running ${ran}m. Claude doesn't share output while it runs`;
		case "unknown":
			return `${tool.name} has shown no progress for ${quiet}m`;
	}
};

/**
 * D64: a silence's timeline notice. A tool's names the tool. A Run whose input was admitted as a
 * continuation gets the continuation's words; the event log answers that on replay too.
 */
const silenceNote = (
	event: StoredEvent,
	provider: ProviderKind,
	silence: Silence,
	index: number,
) =>
	Effect.gen(function* () {
		if (silence.subject === "tool")
			return {
				key: "silence",
				index,
				text: quietToolText(
					silence.tool,
					event.createdAt,
					getProviderDriver(provider)?.toolOutput ?? "unknown",
				),
			};
		const sql = yield* SqlClient.SqlClient;
		const [continuation] = yield* sql<{ hit: number }>`
			SELECT 1 AS hit FROM events r JOIN events a ON a.session_id = r.session_id
				AND a.type = 'input.admitted'
				AND json_extract(a.data, '$.inputId') = json_extract(r.data, '$.inputId')
				AND json_extract(a.data, '$.continuation') = 1
			WHERE r.session_id = ${event.sessionId} AND r.type = 'run.requested'
				AND json_extract(r.data, '$.runId') = ${silence.runId}
			LIMIT 1`;
		return {
			key: "silence",
			index,
			text: continuation
				? "The continuation got no response. Stop it to try again."
				: "No response for 2 minutes. The model may be unavailable or your usage quota may be used up. Stop this turn to try a different model.",
		};
	});

/** The event's command for the decider, or undefined for an event it does not fold. */
/** 8.2: the decider folds only a snapshot's 8.2 fields; the rest is display. */
const snapshotFacts = ({
	tasks,
	receivedAt,
}: EventPayloadMap["evidence.tasks_snapshot"]) => ({
	...(receivedAt === undefined ? {} : { receivedAt }),
	tasks: tasks.map(({ key, taskType, subagentType, description, ambient }) => ({
		key,
		taskType,
		...(subagentType === undefined ? {} : { subagentType }),
		description,
		ambient,
	})),
});

/** 8.3 (hyx7k.4): the daemon names every Task Run it ends lost or stopped, and why. */
const logEndedTaskRuns = (
	sessionId: string,
	before: LedgerView,
	view: LedgerView,
) => {
	const ended = new Set(
		before.taskRuns
			?.filter(({ state }) => state === "ended")
			.map(({ key }) => JSON.stringify(key)),
	);
	return Effect.forEach(
		view.taskRuns?.filter(
			({ key, outcome }) =>
				(outcome === "lost" || outcome === "stopped") &&
				!ended.has(JSON.stringify(key)),
		) ?? [],
		({ key, outcome, reason }) =>
			Effect.logInfo(`Task Run ended ${outcome}`, {
				sessionId,
				key,
				reason: reason ?? "provider",
			}),
		{ discard: true },
	);
};

/**
 * 3.4: a ledger effect's outcome names decide's token; any other names main's
 * (commandId, transmission), and the host composes that transmission's token.
 */
const effectOutcome = ({
	commandId,
	transmission,
	token,
	outcome,
}: Extract<
	StoredEvent,
	{ type: "evidence.effect_outcome" }
>["data"]): LedgerCommand => ({
	verb: "observe",
	observation:
		token === undefined
			? {
					tag: "Answer",
					token: sendToken("tx", commandId, transmission),
					kind: "effect_outcome",
					transmission: { commandId, transmission },
					outcome,
				}
			: {
					tag: "Answer",
					token: token as SendToken,
					kind: "effect_outcome",
					outcome,
				},
});

/** 8.3 (CONTRACT.md 2823-2828): a Claude wake ended by its result, which main stores no event for,
 *  folds that result, its outcome with it; with none it ends at turn_ended. */
const wakeEnd = (
	event: Extract<StoredEvent, { readonly type: "evidence.turn_ended" }>,
): Extract<LedgerCommand, { readonly verb: "observe" }>["observation"] => {
	const { label, result } = event.data;
	const named = { tag: "Unsolicited", label, eventId: event.eventId } as const;
	if (result === undefined) return { ...named, kind: "turn_ended" };
	return {
		...named,
		kind: "result",
		outcome: result.outcome,
		...(result.code === undefined
			? {}
			: { error: { code: result.code, retryable: false } }),
	};
};

export const commandFor = (
	event: StoredEvent,
	provider: ProviderKind,
	state: SessionLedgerState,
): Effect.Effect<LedgerCommand | undefined, SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const main = (observation: LedgerCommand & { verb: "observe" }) =>
			observation;
		switch (event.type) {
			case "input.sent": {
				// 3.9 D58: admit is main's handoff; its request is the admission's (gap, reported).
				// Without its images: decide reads no request field, and entry_json holds no
				// AttachmentRef, so attachment retention keeps one owner, input.admitted.
				const [admitted] = yield* sql<{ request: string }>`
					SELECT json_remove(json_extract(data, '$.request'), '$.images') AS request FROM events
					WHERE session_id = ${event.sessionId} AND type = 'input.admitted'
						AND json_extract(data, '$.inputId') = ${event.data.inputId}
						AND sequence < ${event.sequence}
					ORDER BY sequence DESC LIMIT 1`;
				if (!admitted) return undefined;
				return {
					verb: "admit",
					inputId: event.data.inputId,
					delivery: event.data.steer ? "steer" : "queue",
					request: JSON.parse(admitted.request) as InputRequest,
				};
			}
			case "run.requested":
				return main({
					verb: "observe",
					observation: {
						tag: "Main",
						eventId: event.eventId,
						kind: "run_requested",
						runId: event.data.runId,
						inputId: event.data.inputId,
						// 3.4: a direct start is its own transmission; the driver's trait names it (gap).
						direct: getProviderDriver(provider)?.runsOpenCodeServer === true,
					},
				});
			case "message.created": {
				// 9 (CONTRACT.md 3032-3033, 3101-3102): OpenCode's echo of a prompt, its user message under
				// the conduit id main gave it, is that input's acceptance (3.4, 506-507), which beats an
				// earlier absent reading (564, 3128-3131). Conduit's own placement carries the bare input id.
				// A summarize names no conduit id, so its echo is the one the adapter tagged with its input:
				// without it a compaction stays unconfirmed past main's terminal (AMENDMENT-2026-11-16 E2).
				const inputId =
					event.data.role === "user" &&
					getProviderDriver(provider)?.runsOpenCodeServer === true
						? (inputIdFromOpenCodeMessageId(event.data.messageId) ??
							(event.data.inputId !== event.data.messageId
								? event.data.inputId
								: undefined))
						: undefined;
				if (inputId === undefined) return undefined;
				// 3.4: a direct start's token is its run.requested runId; the echo names no try, so the latest.
				const [requested] = yield* sql<{ runId: string }>`
					SELECT json_extract(data, '$.runId') AS runId FROM events
					WHERE session_id = ${event.sessionId} AND type = 'run.requested'
						AND json_extract(data, '$.inputId') = ${inputId}
						AND sequence < ${event.sequence}
					ORDER BY sequence DESC LIMIT 1`;
				if (!requested) return undefined;
				return {
					verb: "observe",
					observation: {
						tag: "Answer",
						token: requested.runId as SendToken,
						kind: "input_accepted",
						nativeMessageId: event.data.messageId,
					},
				};
			}
			case "run.started":
				return main({
					verb: "observe",
					observation: {
						tag: "Main",
						eventId: event.eventId,
						kind: "run_started",
						// 3.9: the run main started the input in; a native message's names the requested Run.
						runId: event.metadata.runId ?? event.data.requestedRunId,
						inputId: event.data.inputId,
						requestedRunId: event.data.requestedRunId,
					},
				});
			case "turn.completed":
			case "turn.error":
			case "turn.interrupted":
			case "session.status": {
				// 3.9 D59: main's terminal rule; a wake's turn.completed under an ended Run ends nothing (F18).
				const outcome = runTerminalStatus(event, event.provider);
				const runId = event.metadata.runId;
				if (
					event.type === "session.status" &&
					getProviderDriver(provider)?.runsOpenCodeServer === true
				) {
					// 8.3, D47, 9 (CONTRACT.md 2817-2823, 3032, 3089): OpenCode busy with no active Run is an
					// unsolicited turn on its process's label, a wake Run; idle is that label's query_ended,
					// read only for a wake Run (gap: the contract names no event for it, 874, 4720).
					const active = viewLedger(state).active;
					const kind =
						event.data.status === "idle"
							? active?.origin === "wake"
								? "query_ended"
								: undefined
							: event.data.status !== "error" && active === undefined
								? "turn_started"
								: undefined;
					// 3.9: a status naming a run main requested stays main's, even after its Run ended.
					const [started] = kind
						? yield* sql<{ label: string }>`
							SELECT json_extract(data, '$.label') AS label FROM events
							WHERE session_id = ${event.sessionId} AND type = 'evidence.process_started'
								AND sequence < ${event.sequence}
								AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = ${event.sessionId}
									AND type = 'run.requested' AND json_extract(data, '$.runId') = ${runId ?? null})
							ORDER BY sequence DESC LIMIT 1`
						: [];
					if (kind && started)
						return {
							verb: "observe",
							observation: {
								tag: "Unsolicited",
								label: started.label,
								eventId: event.eventId,
								kind,
							},
						};
				}
				if (!outcome || !runId) return undefined;
				const code =
					event.type === "turn.error" || event.type === "turn.interrupted"
						? event.data.code
						: undefined;
				return main({
					verb: "observe",
					observation: {
						tag: "Main",
						eventId: event.eventId,
						kind: "run_terminal",
						runId,
						outcome,
						...(code === undefined ? {} : { code }),
					},
				});
			}
			case "run.dispatched": {
				const { runId, runnerId, commandId, transmission } = event.data;
				if (commandId === undefined || transmission === undefined)
					return undefined;
				return {
					verb: "observe",
					observation: {
						tag: "Answer",
						token: sendToken("hold", commandId, transmission),
						kind: "run_dispatched",
						runId,
						runnerId,
						commandId,
						transmission,
					},
				};
			}
			case "run.released":
				return {
					verb: "observe",
					observation: {
						tag: "Answer",
						token: sendToken(
							"hold",
							event.data.commandId,
							event.data.transmission,
						),
						kind: "run_released",
						// The stored Refused names no why; the ledger reads it as exiting (gap, reported).
						reason:
							event.data.reason === "Refused"
								? { tag: "Refused", why: "exiting" }
								: event.data.reason,
					},
				};
			case "interrupt.requested": {
				const commandId = event.metadata.commandId;
				if (commandId === undefined) return undefined;
				const deadlineAt = event.data.stop?.deadlineAt ?? null;
				// 5.1 D58: Run now is the interrupt main's interruptForInput commits after its
				// input.interrupt_requested; the stored interrupt names no input (gap, reported).
				// Keyed by session, so the read never walks other sessions' history (RL-063).
				const [latest] = yield* sql<{ type: string; input_id: string }>`
					SELECT type, json_extract(data, '$.inputId') AS input_id FROM events
					WHERE session_id = ${event.sessionId}
						AND type IN ('input.interrupt_requested', 'interrupt.requested')
						AND sequence < ${event.sequence}
					ORDER BY sequence DESC LIMIT 1`;
				return {
					verb: "control",
					control:
						latest?.type === "input.interrupt_requested"
							? {
									kind: "run_now",
									commandId,
									inputId: latest.input_id,
									deadlineAt,
								}
							: { kind: "stop", commandId, deadlineAt },
				};
			}
			case "session.end_requested": {
				const commandId = event.metadata.commandId;
				if (commandId === undefined) return undefined;
				return {
					verb: "control",
					control: {
						kind: "end",
						commandId,
						// L6: U2's retire folds no deadline.
						deadlineAt: event.data.retireRunIds
							? null
							: (event.data.stop?.deadlineAt ?? null),
						...(event.data.confirmed === undefined
							? {}
							: { confirmed: event.data.confirmed }),
					},
				};
			}
			// 8.4: the browser's Stop tasks; decide reads the live tasks at this fold.
			case "tasks.stop_requested":
				return {
					verb: "control",
					control: { kind: "stop_tasks", tasks: event.data.tasks },
				};
			// 8.4, D45: the browser's confirm; decide rejects one older than the latest snapshot.
			case "escalation.confirmed":
				return {
					verb: "control",
					control: {
						kind: "confirm_escalation",
						snapshotEntry: event.data.snapshotEntry,
					},
				};
			// Gap: 8.4 (2870-2899) gives the gate no cancel; a withdrawn send or delete drops its held close.
			// The gate decides whether it holds this close; the outbox's held status only mirrors it.
			case "input.cancelled":
			case "escalation.dismissed":
				return {
					verb: "control",
					control: {
						kind: "dismiss_escalation",
						commandId:
							event.type === "input.cancelled"
								? `inbox-close:${event.data.inputId}`
								: event.data.commandId,
					},
				};
			case "native_command.requested": {
				const commandId = event.metadata.commandId;
				if (commandId === undefined) return undefined;
				return {
					verb: "control",
					control: { kind: "native_command", commandId, text: event.data.text },
				};
			}
			case "evidence.command_receipt":
				// D61: a native command's receipts are unsolicited, by its commandId.
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						label: event.data.label,
						eventId: event.eventId,
						kind: "command_lifecycle",
						commandId: event.data.commandId,
						state: event.data.state,
					},
				};
			case "evidence.process_started":
				return {
					verb: "settle",
					settlement: {
						kind: "process_started",
						label: event.data.label,
						reattached: event.data.reattached,
					},
				};
			case "evidence.process_lost":
				return {
					verb: "settle",
					settlement: {
						kind: "process_lost",
						runnerId: event.data.runnerId,
						retiredAt: event.data.retiredAt,
					},
				};
			case "evidence.alarm_fired":
				return {
					verb: "settle",
					settlement: {
						kind: "alarm_fired",
						...(yield* silenceReading(event)),
					},
				};
			case "evidence.daemon_started":
				return { verb: "settle", settlement: { kind: "daemon_started" } };
			case "evidence.hold_exhausted":
				return {
					verb: "settle",
					settlement: {
						kind: "hold_exhausted",
						commandId: event.data.commandId,
					},
				};
			case "evidence.effect_outcome":
				return effectOutcome(event.data);
			case "evidence.probe_result":
				return {
					verb: "observe",
					observation: {
						tag: "Answer",
						token: event.data.token as SendToken,
						kind: "probe_result",
						finding: event.data.finding,
					},
				};
			case "evidence.turn_started":
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						eventId: event.eventId,
						kind: "turn_started",
						...event.data,
					},
				};
			case "evidence.tasks_snapshot":
				// 8.2: the decider folds only the snapshot's 8.2 fields; the rest is display.
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						label: event.data.label,
						eventId: event.eventId,
						kind: "tasks_snapshot",
						...snapshotFacts(event.data),
					},
				};
			case "evidence.tasks_confirmed":
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						eventId: event.eventId,
						kind: "tasks_confirmed",
						...event.data,
					},
				};
			case "evidence.task_event":
				// 8.3 (hyx7k.4): one Task Run's evidence, a fact the ledger alone applies.
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						label: event.data.label,
						eventId: event.eventId,
						kind: "task_event",
						key: event.data.key,
						event: event.data.event,
					},
				};
			case "evidence.main_thread_idle":
				return {
					verb: "observe",
					observation: {
						tag: "Unsolicited",
						eventId: event.eventId,
						kind: "main_thread_idle",
						...event.data,
					},
				};
			case "evidence.turn_ended":
				return { verb: "observe", observation: wakeEnd(event) };
			case "evidence.server_seen":
				return {
					verb: "settle",
					settlement: { kind: "server_seen", ...event.data },
				};
			case "evidence.server_gone":
				return {
					verb: "settle",
					settlement: { kind: "server_gone", server: event.data.server },
				};
			case "permission.asked":
			case "question.asked":
			case "permission.resolved":
			case "question.resolved":
			case "evidence.interaction_resolved": {
				// 3.10 (CONTRACT.md 1085-1091): an async question (Codex, answered by a new message) waits on
				// no process, so it is no interaction: it never holds silence, and no commit, retirement or
				// session end resolves it. Its resolution names no interaction the book holds.
				if (event.type === "question.asked" && event.data.delivery === "async")
					return undefined;
				const opencode =
					getProviderDriver(provider)?.runsOpenCodeServer === true;
				const { id: interactionId, providerProcessId } = event.data;
				// 3.10 (CONTRACT.md 1007-1014): a runner's answer from main, its control-outbox commit's
				// commandId; the ledger's own timeout answer carries the commandId it issued, so it folds
				// as a repeat. A timeout recorded before the ledger owned it names its row after the
				// event, as enqueueCommittedControlAnswers does. First wins. OpenCode's resolves natively.
				const commandId = opencode
					? undefined
					: (event.metadata.commandId ??
						(event.metadata.source === "permission-timeout" &&
						providerProcessId !== undefined
							? `legacy-answer:${event.eventId}`
							: undefined));
				if (event.type === "permission.resolved" && commandId !== undefined)
					return {
						verb: "control",
						control: {
							kind: "answer",
							commandId,
							interactionId,
							answer: event.data.decision,
						},
					};
				if (event.type === "question.resolved" && commandId !== undefined)
					return {
						verb: "control",
						control: {
							kind: "answer",
							commandId,
							interactionId,
							answer: event.data.answers,
						},
					};
				// 2.1 row 205, 3.10 (CONTRACT.md 216, 999-1006): an OpenCode interaction belongs to the
				// label its session's process reported last (gap, reported); a runner's (Claude, Codex,
				// Cursor) to its runner's, the prompt's providerProcessId (project-event-sink.ts 234).
				const runnerId = opencode ? null : (providerProcessId ?? null);
				if (!opencode && runnerId === null) return undefined;
				const [started] = yield* sql<{ label: string }>`
					SELECT json_extract(data, '$.label') AS label FROM events
					WHERE session_id = ${event.sessionId} AND type = 'evidence.process_started'
						AND (${runnerId} IS NULL OR json_extract(data, '$.runnerId') = ${runnerId})
						AND sequence < ${event.sequence}
					ORDER BY sequence DESC LIMIT 1`;
				if (!started) return undefined;
				const at = {
					tag: "Unsolicited",
					label: started.label,
					eventId: event.eventId,
					interactionId,
				} as const;
				return {
					verb: "observe",
					observation:
						event.type === "permission.asked" || event.type === "question.asked"
							? {
									...at,
									kind: "interaction_requested",
									interactionKind:
										event.type === "permission.asked"
											? "permission"
											: "question",
								}
							: { ...at, kind: "interaction_resolved" },
				};
			}
			case "evidence.delivery_indeterminate":
				return {
					verb: "observe",
					// The direct marker reads as delivery_unknown, never the hold fact a send with no hold
					// cannot produce (CONTRACT.md 527, 1818); a direct start's token is its runId (3.4).
					observation: {
						tag: "Answer",
						token: event.data.runId as SendToken,
						kind: "effect_outcome",
						outcome: { tag: "delivery_unknown" },
					},
				};
			default:
				return undefined;
		}
	});

const ledgerEffect = (effect: RunEffect) =>
	effect.kind === "probe" ||
	effect.kind === "stop_task" ||
	effect.kind === "cancel_request"
		? effect
		: undefined;

const FOLDED = [
	"session.created",
	"input.sent",
	"run.requested",
	"message.created",
	"run.started",
	"turn.completed",
	"turn.error",
	"turn.interrupted",
	"session.status",
	"run.dispatched",
	"run.released",
	"interrupt.requested",
	"session.end_requested",
	"tasks.stop_requested",
	"escalation.confirmed",
	"escalation.dismissed",
	"input.cancelled",
	"native_command.requested",
	"evidence.process_started",
	"evidence.process_lost",
	"evidence.alarm_fired",
	"evidence.daemon_started",
	"evidence.effect_outcome",
	"evidence.probe_result",
	"evidence.turn_started",
	"evidence.turn_ended",
	"evidence.main_thread_idle",
	"evidence.command_receipt",
	"evidence.tasks_snapshot",
	"evidence.tasks_confirmed",
	"evidence.task_event",
	"evidence.interaction_resolved",
	"evidence.delivery_indeterminate",
	"evidence.hold_exhausted",
	"evidence.server_seen",
	"evidence.server_gone",
	"permission.asked",
	"permission.resolved",
	"question.asked",
	"question.resolved",
] as const;
const folded = new Set<string>(FOLDED);
const activity = new Set<string>(ACTIVITY_TYPES);
const HANDLES = [...new Set([...FOLDED, ...ACTIVITY_TYPES])];

/** The ledger an event folds into; D64: activity loads it only while its row says a notice is outstanding. */
const ledgerFor = (event: StoredEvent) =>
	Effect.gen(function* () {
		if (!folded.has(event.type)) {
			const sql = yield* SqlClient.SqlClient;
			const [outstanding] = yield* sql<{ hit: number }>`
				SELECT 1 AS hit FROM run_ledger_sessions
				WHERE session_id = ${event.sessionId} AND notice_outstanding = 1`;
			if (!outstanding) return undefined;
		}
		return yield* loadLedger(event.sessionId);
	});

/** D64 withdrawal: activity no other command folds withdraws an outstanding notice; a tool's names it. */
const ledgerCommandFor = (event: StoredEvent, ledger: Ledger) =>
	Effect.map(
		commandFor(event, ledger.provider, ledger.state),
		(command): LedgerCommand | undefined =>
			command ??
			(!activity.has(event.type) || !ledger.row?.noticeOutstanding
				? undefined
				: event.type === "tool.started" ||
						event.type === "tool.running" ||
						event.type === "tool.completed"
					? {
							verb: "activity",
							tool: {
								id: event.data.partId,
								ended: event.type === "tool.completed",
							},
						}
					: { verb: "activity" }),
	);

/** D64 withdrawal: the arm alone stamps a withdrawn notice, with the fact that decided it. */
const stampWithdrawn = (
	sessionId: string,
	event: StoredEvent,
	ids: readonly string[],
) =>
	Effect.gen(function* () {
		if (ids.length === 0) return [];
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* sql<{ id: string }>`UPDATE messages
			SET withdrawn_sequence = ${event.sequence}
			WHERE session_id = ${sessionId} AND withdrawn_sequence IS NULL
				AND id IN ${sql.in(ids)}
			RETURNING id`;
		return rows.map(({ id }) => id);
	});

/**
 * D64 (5dwwx.32.3): a subagent's progress, any activity but a ping, is activity for every
 * session above it, naming the child on the path to each. Only a session whose row says a notice
 * is outstanding loads its ledger, so a subagent's events cost one walk up its parents. A nested
 * Task row's own tool.running is a ping too (5dwwx.32.1). Claude parents a nested subagent to the
 * root, so the Task rows above the event's session name the child, read only once a notice is
 * outstanding; without a Task row the child on the parent_id path stands in (5dwwx.32.8).
 */
const withdrawAbove = (event: StoredEvent, ctx: ProjectionContext) =>
	Effect.gen(function* () {
		if (!activity.has(event.type) || event.type === "provider.alive")
			return untouched;
		const sql = yield* SqlClient.SqlClient;
		const ping = event.type === "tool.running" ? event.data.partId : null;
		const above = yield* sql<{ session_id: string; subagent: string }>`
			WITH RECURSIVE up(id, subagent) AS (
				SELECT parent_id, id FROM sessions
					WHERE id = ${event.sessionId} AND side_thread = 0 AND parent_id IS NOT NULL
						AND NOT EXISTS (SELECT 1 FROM message_parts p WHERE p.id = ${ping}
							AND ${sql.literal(TASK_SUBAGENT_SQL)} IS NOT NULL)
				UNION SELECT s.parent_id, s.id FROM up JOIN sessions s ON s.id = up.id
					WHERE s.side_thread = 0 AND s.parent_id IS NOT NULL)
			SELECT r.session_id, up.subagent FROM up
				JOIN run_ledger_sessions r ON r.session_id = up.id AND r.notice_outstanding = 1`;
		const tasks = above.length === 0 ? [] : yield* taskChain(event.sessionId);
		return yield* Effect.forEach(above, ({ session_id, subagent }) =>
			withdrawFor(
				session_id,
				tasks.find((task) => task.session_id === session_id)?.subagent ??
					subagent,
				event,
			),
		).pipe(Effect.flatMap((ids) => stampMessage(ids.flat(), ctx)));
	});

/** Folds `event` into `sessionId`'s ledger as its `subagent`'s activity; returns the notices withdrawn. */
const withdrawFor = (sessionId: string, subagent: string, event: StoredEvent) =>
	Effect.gen(function* () {
		const ledger = yield* loadLedger(sessionId);
		if (!ledger || event.sequence <= ledger.eventSequence) return [];
		// Activity mints no id and issues no effect, so the walk runs none.
		const decision = decide(
			ledger.state,
			{ verb: "activity", subagent },
			{
				now: event.createdAt,
				sequence: event.sequence,
				newId: () => `${event.sequence}.${sessionId}`,
				policy: RUN_LEDGER_POLICY,
			},
		);
		if (decision.tag === "Rejected" || decision.events.length === 0) return [];
		yield* commitLedger(sessionId, ledger, decision, {
			event: event.sequence,
		});
		return yield* stampWithdrawn(sessionId, event, decision.withdrawn);
	});

const untouched: ProjectionTouch = {
	sessionIds: [],
	collections: [],
};

/**
 * conduit-test-819ve.26: thinking ends with its Run or its runner scope, a wake reply's opened
 * after its provider Run ended included. Its span keeps its last activity.
 */
const endThinking = (runs: readonly string[], ctx: ProjectionContext) =>
	Effect.gen(function* () {
		if (runs.length === 0) return untouched;
		const sql = yield* SqlClient.SqlClient;
		const ended = yield* sql<{ message_id: string }>`
			UPDATE message_parts SET status = 'completed', version = ${ctx.version}
			WHERE type = 'thinking' AND status = 'running'
				AND run_id IN (SELECT value FROM json_each(${JSON.stringify(runs)}))
			RETURNING message_id`;
		return yield* stampMessage(
			[...new Set(ended.map(({ message_id }) => message_id))],
			ctx,
		);
	});

/**
 * 8.1: a fact that moves no entry hands the view over on its session's first touch in this
 * process. conduit-test-hyx7k.2 (F5): a repeat of the live list moves none either, yet its display
 * (detail, Child Session, parent task) can be newer than the one last handed over.
 */
const handsOverUnmoved = (
	event: StoredEvent,
	decision: Decision<unknown>,
	view: LedgerView,
	handedOver: ReadonlySet<string>,
) =>
	!handedOver.has(event.sessionId) ||
	(decision.tag === "Accepted" &&
		event.type === "evidence.tasks_snapshot" &&
		view.tasks.tag === "live" &&
		view.tasks.label === event.data.label);

/** A function declaration: projectors-effect imports it while this module imports that one. */
export function makeRunLedgerArm(): Omit<EffectProjector, "handles"> & {
	readonly handles: typeof HANDLES;
} {
	// 8.1: the reader's copy lives in memory, so each session's view is handed over on its first
	// touch in this process, not only when it moves; a restart then shows the tasks it knew.
	const handedOver = new Set<string>();
	let warmed = false;
	return {
		name: "run-ledger",
		handles: HANDLES,
		project: (event: StoredEvent, ctx: ProjectionContext) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				const handOver = (
					sessionId: string,
					view: LedgerView,
					snapshot: TasksSnapshot | undefined,
				) =>
					queuePendingWrite(sql, `run-ledger-tasks:${sessionId}`, {
						apply: Effect.void,
						committed: () => {
							const wakes = ledgerTasksWakes.get(sql);
							if (!wakes?.size) return;
							handedOver.add(sessionId);
							for (const wake of wakes)
								wake(sessionId, view.tasks, snapshot, view);
						},
					});
				// The display of a first hand-over's tasks, live or last known: its latest stored snapshot.
				// The runner sends no list again after a restart (8.3), so nothing later restores it.
				const storedSnapshot = (
					sessionId: string,
					tasks: LedgerView["tasks"],
					upTo = Number.MAX_SAFE_INTEGER,
				) =>
					tasks.tag === "none"
						? Effect.succeed(undefined)
						: sql<{ data: string; created_at: number }>`
								SELECT data, created_at FROM events WHERE session_id = ${sessionId}
								AND type = 'evidence.tasks_snapshot' AND sequence <= ${upTo}
								ORDER BY sequence DESC LIMIT 1`.pipe(
								Effect.map(([row]) =>
									row
										? {
												tasks: (
													JSON.parse(
														row.data,
													) as EventPayloadMap["evidence.tasks_snapshot"]
												).tasks,
												at: row.created_at,
											}
										: undefined,
								),
							);
				if (!warmed) {
					// 3.12 Load: rebuild only sessions with open work; others load on first touch.
					warmed = true;
					for (const { session_id } of yield* sql<{
						session_id: string;
					}>`SELECT session_id FROM run_ledger_sessions WHERE state = 'Open'`) {
						const warm = yield* loadLedger(session_id);
						// 8.1: the reader learns a restarted session's open work now, not at its next event.
						if (warm && session_id !== event.sessionId) {
							const view = viewLedger(warm.state);
							handOver(
								session_id,
								view,
								yield* storedSnapshot(session_id, view.tasks),
							);
						}
					}
				}
				// 3.3 (CONTRACT.md 312): the Session's provider, stored when the session is created so
				// no first load infers it (gap: the contract names no time for it, reported).
				if (event.type === "session.created") {
					if (isKnownDriverKind(event.data.driver))
						yield* createLedgerSession(event.sessionId, event.data.driver);
					return untouched;
				}
				yield* writeOutcomeRow(event.projectId, event, ctx);
				const ledger = yield* ledgerFor(event);
				if (!ledger || event.sequence <= ledger.eventSequence) return untouched;
				const command = yield* ledgerCommandFor(event, ledger);
				if (!command) return untouched;
				let minted = 0;
				const decision = decide(ledger.state, command, {
					now: event.createdAt,
					sequence: event.sequence,
					// 3.4: ids from the folded event's sequence, so a replay mints the same ones.
					newId: () => `${event.sequence}.${minted++}`,
					policy: RUN_LEDGER_POLICY,
				});
				if (decision.tag === "Rejected" || decision.events.length === 0) {
					// LI11: the event is decided even when nothing changes, so it is never decided again.
					yield* commitLedger(
						event.sessionId,
						ledger,
						{ events: [], alarmAt: ledger.row?.alarmAt ?? undefined },
						{ event: event.sequence },
					);
					const view = viewLedger(ledger.state);
					if (handsOverUnmoved(event, decision, view, handedOver))
						handOver(
							event.sessionId,
							view,
							yield* storedSnapshot(
								event.sessionId,
								view.tasks,
								event.sequence,
							),
						);
					return untouched;
				}
				const before = viewLedger(ledger.state);
				const { ledger: next, view } = yield* commitLedger(
					event.sessionId,
					ledger,
					decision,
					{ event: event.sequence },
				);
				const { state } = next;
				wakeScheduler(
					sql,
					[ledger.row?.alarmAt ?? null, next.row?.alarmAt ?? null],
					[before.interactions, view.interactions],
				);
				if (
					JSON.stringify(view.nativeCommands) !==
					JSON.stringify(before.nativeCommands)
				)
					queuePendingWrite(sql, `run-ledger-commands:${event.sessionId}`, {
						apply: Effect.void,
						committed: () => {
							for (const wake of ledgerNativeCommandsWakes.get(sql) ?? [])
								wake(event.sessionId, view.nativeCommands);
						},
					});
				// 8.4 L5 (CONTRACT.md 2907-2913): each label's lost work, decided once, is a timeline notice
				// at the fact that decided it, so it replays after a reload. The names come from that
				// label's latest stored snapshot, which carries each task's command.
				const notes: {
					readonly key: string;
					readonly index?: number;
					readonly text: string;
				}[] = [];
				for (const [index, lost] of view.lostWork
					.slice(before.lostWork.length)
					.entries()) {
					const [stored] =
						lost.tag === "known"
							? yield* sql<{ data: string }>`
									SELECT data FROM events WHERE session_id = ${event.sessionId}
									AND type = 'evidence.tasks_snapshot' AND sequence <= ${event.sequence}
									AND json_extract(data, '$.label') = ${lost.label}
									ORDER BY sequence DESC LIMIT 1`
							: [];
					const details = new Map(
						(stored
							? (
									JSON.parse(
										stored.data,
									) as EventPayloadMap["evidence.tasks_snapshot"]
								).tasks
							: []
						).map((task) => [task.key.taskId, task.detail]),
					);
					const text =
						lost.tag === "known"
							? `Background work ended: ${lost.tasks
									.map((task) => {
										const detail = details.get(task.key.taskId);
										return backgroundTaskText({
											kind: task.kind,
											type: task.taskType,
											description: task.description,
											...(detail ? { detail } : {}),
										});
									})
									.join(", ")}`
							: "Background work may have been lost";
					notes.push({ key: "lost-work", index, text });
				}
				// 8.4 (CONTRACT.md 2866): a failed stop is a diagnostic. It is a timeline notice whenever it
				// lands, so one after the browser stopped waiting is still shown; a stop whose task has
				// already left failed at nothing, so it shows nothing.
				const [failedStop] =
					event.type === "evidence.effect_outcome" &&
					(event.data.outcome.tag === "permanent" ||
						event.data.outcome.tag === "not_sent") &&
					view.tasks.tag === "live"
						? yield* sql<{ key: string }>`
								SELECT json_extract(payload_json, '$.effect.key') AS key FROM provider_command_outbox
								WHERE command_id = ${event.data.commandId} AND effect_type = 'stop_task'`
						: [];
				const stopKey = failedStop
					? (JSON.parse(failedStop.key) as TaskKey)
					: undefined;
				const stillLive =
					stopKey && view.tasks.tag === "live"
						? view.tasks.tasks.find(
								(task) =>
									task.key.taskId === stopKey.taskId &&
									task.key.runId === stopKey.runId,
							)
						: undefined;
				if (stillLive) {
					const detail = (yield* storedSnapshot(
						event.sessionId,
						view.tasks,
						event.sequence,
					))?.tasks.find(
						(task) => task.key.taskId === stillLive.key.taskId,
					)?.detail;
					notes.push({
						key: "stop-failed",
						text: `Could not stop ${backgroundTaskText({
							kind: stillLive.kind,
							type: stillLive.taskType,
							description: stillLive.description,
							...(detail ? { detail } : {}),
						})}; it is still running`,
					});
				}
				// D64: a silence is a timeline notice at the alarm that noticed it; the model's in the old timer's words.
				notes.push(
					...(yield* Effect.forEach(decision.silences, (silence, index) =>
						silenceNote(event, ledger.provider, silence, index),
					)),
				);
				const withdrawn = yield* stampWithdrawn(
					event.sessionId,
					event,
					decision.withdrawn,
				);
				// Before the seal: a notice from the fact that ended a Run is that Run's last word.
				const noticed = yield* stampMessage(
					[
						...(yield* Effect.forEach(notes, (note) =>
							writeTranscriptNotice(event, note, {
								version: ctx.version,
								runWasOpen: before.active !== undefined,
							}),
						)).flat(),
						...withdrawn,
					],
					ctx,
				);
				if (event.type === "evidence.tasks_snapshot")
					handOver(event.sessionId, view, {
						tasks: event.data.tasks,
						at: event.createdAt,
					});
				else if (!handedOver.has(event.sessionId))
					handOver(
						event.sessionId,
						view,
						yield* storedSnapshot(event.sessionId, view.tasks, event.sequence),
					);
				else if (activityOf(view) !== activityOf(before))
					handOver(event.sessionId, view, undefined);
				// 3.1: during replay nothing is issued; the fold alone is rebuilt.
				if (!ctx.replaying) {
					yield* logEndedTaskRuns(event.sessionId, before, view);
					let inserted = false;
					for (const issued of decision.effects) {
						const effect =
							issued.tag === "Tokened"
								? ledgerEffect(issued.effect)
								: undefined;
						if (!effect || issued.tag !== "Tokened") continue;
						const runId =
							effect.kind === "stop_task"
								? (effect.key.runId ?? null)
								: effect.runId;
						const payload = {
							type: effect.kind,
							sessionId: event.sessionId,
							token: issued.token,
							effect,
							// 3.7: probe transmission 1's retry deadline, issue + max(probeMs, backoff(1)).
							...(effect.kind === "probe"
								? { deadlineAt: event.createdAt + RUN_LEDGER_POLICY.probeMs }
								: {}),
						};
						const written = yield* sql<{ command_id: string }>`
							INSERT OR IGNORE INTO provider_command_outbox (
								request_sequence, command_id, project_key, session_id, provider_id,
								effect_type, payload_json, run_id, provider_process_id, recorded_status, attempt_count,
								requested_at, updated_at)
							SELECT COALESCE(MAX(request_sequence), 0) + 1,
								${`ledger:${runId ?? "session"}:${effect.kind}:${issued.token}`},
								${event.projectId}, ${event.sessionId},
								(SELECT provider FROM sessions WHERE id = ${event.sessionId}),
								${effect.kind}, ${JSON.stringify(payload)}, ${runId}, NULL, 'pending', 0,
								${event.createdAt}, ${event.createdAt}
							FROM provider_command_outbox
							RETURNING command_id`;
						inserted ||= written.length > 0;
					}
					if (inserted) wakeAfterCommit(sql, wakeKey, ledgerEffectWakes);
					// 2.1 row 202 (CONTRACT.md 215, 714-717): a start waits on the fence with no clock, so the
					// commit that releases it, for a held start's own claim too, wakes the held starts (gap,
					// reported).
					if (fenceHolds(ledger.state)) {
						const held = yield* sql<{ run_id: string | null }>`
							SELECT run_id FROM provider_command_outbox
							WHERE project_key = ${event.projectId} AND session_id = ${event.sessionId}
								AND effect_type = 'send_turn' AND status = 'pending'`;
						if (
							[undefined, ...held.map((row) => row.run_id ?? undefined)].some(
								(claim) =>
									fenceHolds(ledger.state, claim) && !fenceHolds(state, claim),
							)
						)
							wakeAfterCommit(sql, fenceWakeKey, ledgerFenceWakes);
					}
					// 8.4 (CONTRACT.md 2875-2899): main's end_session row waits, held, while the gate stores
					// its step, and is claimable again once the ledger issues it, after a restart too. Gap
					// (2903): there the ledger neither holds nor escalates main's end_session.
					const ends = yield* sql<{ command_id: string; status: string }>`
						SELECT command_id, status FROM provider_command_outbox
						WHERE project_key = ${event.projectId} AND session_id = ${event.sessionId}
							AND effect_type = 'end_session' AND status IN ('pending', 'held')`;
					for (const end of ends) {
						const step = endSessionStep(state, end.command_id);
						if (end.status === "pending" && step === "held")
							yield* sql`UPDATE provider_command_outbox SET recorded_status = 'held', updated_at = ${event.createdAt}
								WHERE command_id = ${end.command_id} AND status = 'pending'`;
						else if (end.status === "held" && step === "issued") {
							yield* sql`UPDATE provider_command_outbox SET recorded_status = 'pending', updated_at = ${event.createdAt}
								WHERE command_id = ${end.command_id} AND status = 'held'`;
							wakeAfterCommit(sql, fenceWakeKey, ledgerFenceWakes);
						} else if (end.status === "held" && step === "none")
							yield* sql`UPDATE provider_command_outbox
								SET recorded_status = 'cancelled', error_code = 'confirm_dropped', updated_at = ${event.createdAt}
								WHERE command_id = ${end.command_id} AND status = 'held'`;
					}
				}
				// A folded fact advances the read model (A.21): its session row takes the version.
				const stamped = yield* stampSessionVersions(
					sql,
					[event.sessionId],
					ctx.version,
				);
				const touch: ProjectionTouch = {
					sessionIds: [...noticed.sessionIds, ...stamped],
					collections: [
						...new Set([
							...noticed.collections,
							...(stamped.length > 0 ? (["sessions"] as const) : []),
						]),
					],
					...(noticed.sidebar ? { sidebar: noticed.sidebar } : {}),
				};
				// 82tn.50: an ended Run's rows become its History Node, and the Head moves to it.
				for (const { runId } of decision.ended)
					yield* sealHistoryNode(event.sessionId, runId, event.createdAt);
				// conduit-test-819ve.4: tasks the snapshot dropped end their rows first, so a dropped task
				// reads as delisted, not as ended by a Run this same fact ends.
				const delisted = yield* stampMessage(
					yield* endToolCalls(
						{
							_tag: "Delisted",
							session: event.sessionId,
							tasks: decision.delisted,
							at: event.createdAt,
						},
						ctx,
					),
					ctx,
				);
				// L5: a runner scope's end loses every open row of its label's Runs, background rows and
				// pending questions included, before a Run it ended closes its own.
				const lost = yield* stampMessage(
					yield* endToolCalls(
						{
							_tag: "Lost",
							runs: decision.lost.flatMap(({ runs }) => runs),
							at: event.createdAt,
						},
						ctx,
					),
					ctx,
				);
				// 82tn.45: the Run's terminal classification ends its open foreground tool rows.
				const thinking = yield* endThinking(
					[
						...decision.lost.flatMap(({ runs }) => runs),
						...decision.ended.map(({ runId }) => runId),
					],
					ctx,
				);
				const endedRun = before.active?.runId;
				return endedRun && endedRun !== view.active?.runId
					? mergeTouches([
							touch,
							delisted,
							lost,
							thinking,
							yield* stampMessage(
								yield* endToolCalls(
									{
										_tag: "RunEnded",
										run: endedRun,
										liveTasks: view.tasks,
										at: event.createdAt,
									},
									ctx,
								),
								ctx,
							),
						])
					: mergeTouches([touch, delisted, lost, thinking]);
			}).pipe(
				Effect.zipWith(withdrawAbove(event, ctx), (own, above) =>
					mergeTouches([own, above]),
				),
			),
	};
}
