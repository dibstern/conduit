// The Session Inbox owns every input from send until handoff. A pure decider
// turns the session's inbox view and one command (or drain check) into
// canonical events and an optional handoff; a stateless shell reads the view
// from read models on every call, serialises per session and commits the
// decision. No queue state lives in memory, so a restart has nothing to rebuild.

import {
	Clock,
	Context,
	Deferred,
	Effect,
	Layer,
	Option,
	Schema,
	Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account } from "../../../contracts/account.js";
import { accountLimit } from "../../../contracts/account-limit.js";
import {
	type AccountSwitchBusy,
	LimitRecoverySchema,
} from "../../../contracts/limit-recovery.js";
import { getProviderDriver } from "../../../contracts/provider-instance.js";
import { advanceTouchesScope } from "../../../contracts/read-model-advance.js";
import { isPlaceholderTitle } from "../../../contracts/session-title.js";
import type { NewWorktree } from "../../../contracts/session-workspace.js";
import {
	type InputAdmittedPayload,
	type InputCancelledPayload,
	type InputDelivery,
	type InputInterruptRequestedPayload,
	type InputRequest,
	InputRequestSchema,
	type InputSentPayload,
	type SteerBlocker,
} from "../../../contracts/stored-event.js";
import type {
	DraftAttachmentMissing,
	InputDraftKey,
} from "../../../contracts/ws-rpc.js";
import { formatErrorDetail } from "../../../errors.js";
import {
	ClaudeEventPersistEffectTag,
	type ClaudeEventPersistFailure,
} from "../../../persistence/effect/claude-event-persist-effect.js";
import {
	type CommitAndSignalFailure,
	type CommitAndSignalJoin,
	type CommitAndSignalProject,
	makeCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { readOwedRealignment } from "../../../persistence/effect/head-realignment.js";
import { requeueFailedSteers } from "../../../persistence/effect/input-requeue-effect.js";
import { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import { loadLedger } from "../../../persistence/effect/run-ledger-store.js";
import {
	type CanonicalEvent,
	canonicalEvent,
	type EventPayloadMap,
} from "../../../persistence/events.js";
import { inboxRunStatusQuery } from "../../../persistence/inbox-run-status-query.js";
import type { ProviderInstanceFailure } from "../../../provider/errors.js";
import { ProviderRegistryTag } from "../../../provider/provider-registry.js";
import { closeConfirm } from "../../../provider/run-ledger/run-ledger-decider.js";
import {
	assertSessionRunnerAvailable,
	RunnerProviderInstance,
} from "../../../provider/runner/runner-provider-instance.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { DaemonTurns } from "../../daemon/Services/daemon-turns.js";
import { OwnerScopes } from "../../daemon/Services/owner-scopes.js";
import { Usage } from "../../daemon/Services/usage.js";
import { type Continuation, ContinuationTag } from "./continuation.js";
import { InputDraftsTag } from "./input-drafts.js";
import {
	type ProviderTurnService,
	ProviderTurnServiceTag,
} from "./provider-turn-service.js";
import { LoggerTag, OrchestrationEngineTag } from "./services.js";
import {
	danglingHeadMoves,
	finishHeadMove,
	headMoveInProgress,
	resendInputId,
} from "./session-command.js";
import { SessionEventBusTag } from "./session-event-bus.js";
import { OverridesStateTag } from "./session-overrides-state.js";
import { SessionTitleServiceTag } from "./session-title-service.js";
import { startNewWorktree } from "./session-workspace.js";

/** A named account uses its driver's captured steering contract. */
export const providerSteers = (account: Account | undefined): boolean =>
	getProviderDriver(account?.driver)?.steering === "native";

// ─── Decider ────────────────────────────────────────────────────────────────

/** What the inbox knows about one session, read fresh for every decision. */
export interface InboxView {
	/** The account whose usage was read for this decision. */
	readonly provider: string | undefined;
	/** Queued inputs, oldest first. */
	readonly queued: readonly InboxInput[];
	/** Oldest queued input whose interrupt request is still awaiting handoff. */
	readonly interruptRequested?: InboxInput | undefined;
	/** An input was handed off as a steer and has not started yet. */
	readonly steering: boolean;
	/** A native turn or run is open, or Stop/account switching fences handoff. */
	readonly busy: boolean;
	/** A Stop's abort is in flight, including after its turn becomes terminal. */
	readonly stopping?: boolean;
	/** A continuation is moving the session to another account. */
	readonly switching?: boolean;
	/** A send's close of the old process is held or running; the send waits for it. */
	readonly closing?: boolean;
	/** A head move started and not moved (82tn.49, ADR-0014): a send queues behind it. */
	readonly headMoving?: boolean;
	/** The session's launch is not ready: its folder does not exist yet, so every input waits. */
	readonly preparing?: boolean;
	/** A closed session's New worktree: pending or creating, every input waits for its move or failure. */
	readonly newWorktree?: NewWorktree["state"] | undefined;
	/** Existing queued inputs are paused in the shared inbox read model. */
	readonly stoppedSinceHandoff: boolean;
	/** A usage limit cut a request off, and it is neither answered nor dismissed. */
	readonly limited: boolean;
	/** Usage reports this account limited until a known future Unix second. */
	readonly usageResetsAt: number | undefined;
	/** A scheduled reset must fire before queued inputs can drain. */
	readonly scheduled: boolean;
	/** The command's input id is already admitted or started. */
	readonly known: boolean;
	/** The session's provider can take an input mid-turn. */
	readonly providerSteers: boolean;
	/** A permission or question prompt waits on the user. */
	readonly promptOpen: boolean;
	/** The request of the latest handoff, which the running turn runs on. */
	readonly running: InputRequest | undefined;
}

export interface InboxInput {
	readonly inputId: string;
	readonly request: InputRequest;
}

export type InboxCommand =
	| {
			readonly _tag: "Submit";
			readonly inputId: string;
			readonly delivery: InputDelivery;
			readonly request: InputRequest;
			/** A head move's resend precedes what was sent while the move landed (82tn.51). */
			readonly ahead?: boolean;
	  }
	| { readonly _tag: "Cancel"; readonly inputId: string }
	| {
			readonly _tag: "SendNow";
			readonly inputId: string;
			readonly interrupt?: boolean;
	  }
	| { readonly _tag: "Drain" };

export type InboxEvent =
	| { readonly type: "input.admitted"; readonly data: InputAdmittedPayload }
	| { readonly type: "input.sent"; readonly data: InputSentPayload }
	| { readonly type: "input.cancelled"; readonly data: InputCancelledPayload }
	| {
			readonly type: "input.interrupt_requested";
			readonly data: InputInterruptRequestedPayload;
	  };

export type InboxDecision =
	| {
			readonly _tag: "Accepted";
			readonly events: readonly InboxEvent[];
			/** The input to hand off; its input.sent commits with the outbox row. */
			readonly handoff?: InboxInput;
			/** The handoff joins the running turn. */
			readonly steer?: true;
			/** Stop the running turn once the events are committed. */
			readonly interrupt?: true;
	  }
	| {
			readonly _tag: "Rejected";
			readonly reason: "already_started" | SteerBlocker;
	  };

const sent = (sessionId: string, inputId: string): InboxEvent => ({
	type: "input.sent",
	data: { sessionId, inputId },
});

// Only a queued input can be removed or sent now; anything else has started
// (or never existed, which the browser cannot tell apart from started).
const ALREADY_STARTED: InboxDecision = {
	_tag: "Rejected",
	reason: "already_started",
};

/** Why `request` cannot join the running turn, if it cannot. */
function steerBlocker(
	view: InboxView,
	request: InputRequest,
): SteerBlocker | undefined {
	if (!view.providerSteers) return "no_steering";
	if (view.promptOpen) return "prompt_open";
	// Commands start a new turn, so the running turn's options do not constrain them.
	if (request.text.trimStart().startsWith("/")) return undefined;
	const { running } = view;
	if (!running) return undefined;
	const runningModel = running.model;
	if (
		runningModel?.providerID !== request.model?.providerID ||
		runningModel?.modelID !== request.model?.modelID ||
		running.contextWindow !== request.contextWindow
	)
		return "model_differs";
	if (running.agent !== request.agent) return "agent_differs";
	if (running.variant !== request.variant) return "variant_differs";
	return undefined;
}

/** Reserve the next turn before stopping the current one. */
const interruptForInput = (
	sessionId: string,
	input: InboxInput,
	events: readonly InboxEvent[],
): InboxDecision => ({
	_tag: "Accepted",
	events: [
		...events,
		{
			type: "input.interrupt_requested",
			data: { sessionId, inputId: input.inputId },
		},
	],
	interrupt: true,
});

/** Hand `input` off into the running turn, or refuse with the reason. */
const steer = (
	sessionId: string,
	view: InboxView,
	input: InboxInput,
	events: readonly InboxEvent[],
): InboxDecision => {
	const reason = steerBlocker(view, input.request);
	if (reason) return { _tag: "Rejected", reason };
	// CONTRACT.md 8.1 (2740): no busy-slash hold; a slash steers like any text.
	return {
		_tag: "Accepted",
		events: [
			...events,
			{
				type: "input.sent",
				data: { sessionId, inputId: input.inputId, steer: true },
			},
		],
		handoff: input,
		steer: true,
	};
};

/**
 * The held send behind a close, the head move in progress (82tn.49), the ready
 * commit of a launch still preparing, or a New worktree's move owns the next turn.
 */
const nextTurnOwned = (view: InboxView): boolean =>
	view.closing ||
	view.headMoving ||
	view.preparing ||
	view.newWorktree === "pending" ||
	view.newWorktree === "creating";

export function decideInbox(
	sessionId: string,
	view: InboxView,
	command: InboxCommand,
): InboxDecision {
	// Pause is derived: a non-empty queue behind a turn stopped or failed since
	// the latest handoff, or behind a usage limit's open cut-off. A steer still
	// answered after Stop leaves it paused. The cut-off lifts when a reply lands
	// (a resume, a switch's continuation, or a new turn) or when it is dismissed.
	const paused =
		view.queued.length > 0 &&
		(view.stoppedSinceHandoff ||
			view.limited ||
			view.usageResetsAt !== undefined ||
			view.scheduled);
	const fenced = nextTurnOwned(view);
	// An unanswered prompt blocks a new handoff even when no owned run is open.
	const idle = !view.busy && !view.steering && !view.promptOpen && !fenced;
	switch (command._tag) {
		case "Submit": {
			if (view.known) return { _tag: "Accepted", events: [] };
			const { inputId, request } = command;
			const admitted: InboxEvent = {
				type: "input.admitted",
				data: { sessionId, inputId, delivery: command.delivery, request },
			};
			if (view.usageResetsAt !== undefined || view.scheduled)
				return { _tag: "Accepted", events: [admitted] };
			if (view.stopping)
				return !view.interruptRequested
					? interruptForInput(sessionId, { inputId, request }, [admitted])
					: { _tag: "Accepted", events: [admitted] };
			// The switch's continuation or a fence owns the next turn.
			if (view.switching || fenced)
				return { _tag: "Accepted", events: [admitted] };
			if (!idle && command.delivery === "steer")
				return steer(sessionId, view, { inputId, request }, [admitted]);
			if (!idle) return { _tag: "Accepted", events: [admitted] };
			// An interrupted input precedes the queue and bypasses its Stop pause.
			const next =
				view.interruptRequested && !view.limited
					? view.interruptRequested
					: paused || command.ahead
						? undefined
						: view.queued[0];
			const handoff = next ?? { inputId, request };
			return {
				_tag: "Accepted",
				events: [admitted, sent(sessionId, handoff.inputId)],
				handoff,
			};
		}
		case "Cancel": {
			const { inputId } = command;
			if (!view.queued.some((input) => input.inputId === inputId))
				return ALREADY_STARTED;
			return {
				_tag: "Accepted",
				events: [{ type: "input.cancelled", data: { sessionId, inputId } }],
			};
		}
		case "SendNow": {
			const input = view.queued.find(
				(queued) => queued.inputId === command.inputId,
			);
			if (!input) return ALREADY_STARTED;
			// A stopping turn cannot take a steer. Reserve the next turn instead, so
			// the Stop pause does not hold this input.
			if (view.stopping)
				return view.interruptRequested
					? { _tag: "Accepted", events: [] }
					: interruptForInput(sessionId, input, []);
			// It waits behind a fence.
			if (fenced) return { _tag: "Accepted", events: [] };
			// Like a queued command's Run now, an open prompt must be answered first.
			if (!idle && command.interrupt)
				return view.promptOpen
					? { _tag: "Rejected", reason: "prompt_open" }
					: interruptForInput(sessionId, input, []);
			// It keeps its place and drains after the switch's continuation.
			if (view.switching) return { _tag: "Accepted", events: [] };
			// A busy session takes it as a steer; refused, it keeps its place.
			if (!idle) return steer(sessionId, view, input, []);
			// Paused or not, an idle session hands this input off.
			return {
				_tag: "Accepted",
				events: [sent(sessionId, input.inputId)],
				handoff: input,
			};
		}
		case "Drain": {
			const next = view.interruptRequested ?? view.queued[0];
			if (
				!idle ||
				!next ||
				view.limited ||
				view.usageResetsAt !== undefined ||
				view.scheduled ||
				(paused && !view.interruptRequested)
			)
				return { _tag: "Accepted", events: [] };
			return {
				_tag: "Accepted",
				events: [sent(sessionId, next.inputId)],
				handoff: next,
			};
		}
	}
}

// ─── Shell ──────────────────────────────────────────────────────────────────

export interface SessionInboxSubmitInput {
	readonly clientId: string;
	readonly sessionId: string;
	readonly inputId: string;
	readonly delivery: InputDelivery;
	readonly request: InputRequest;
	readonly draft?: {
		readonly key: InputDraftKey;
		readonly text?: string;
		readonly attachmentIds: readonly string[];
	};
}

type SendTurnError = Effect.Error<ReturnType<ProviderTurnService["sendTurn"]>>;

export type SessionInboxError =
	| DraftAttachmentMissing
	| SqlError
	| ProviderInstanceFailure
	| AccountSwitchBusy
	| ClaudeEventPersistFailure
	| CommitAndSignalFailure
	| SendTurnError
	| Effect.Error<ReturnType<Continuation["requestContinuation"]>>;

/** A draft write joining the commit that records its input. */
type DraftJoin = CommitAndSignalJoin<DraftAttachmentMissing | SqlError>;

export interface SessionInboxTarget {
	readonly clientId: string;
	readonly sessionId: string;
	readonly inputId: string;
}

export type SessionInboxOutcome = "accepted" | "already_started" | SteerBlocker;

export interface SessionInbox {
	/** Rewind and undo share the input handoff lock, so they cannot race a send. */
	readonly withSession: <A, E, R>(
		sessionId: string,
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	/** Admit an input; `handedOff` is true when this input was sent at once.
	 *  A refused steer admits nothing. */
	readonly submit: (
		input: SessionInboxSubmitInput,
	) => Effect.Effect<
		{ readonly handedOff: boolean } | { readonly refused: SteerBlocker },
		SessionInboxError
	>;
	/** Admit an input inside the caller's commit, after that commit created its session; Submit's
	 *  decision, without its handoff, which the drain after the commit makes. Returns what to run
	 *  once the commit lands: the publication, then any reset request. A refused steer admits nothing. */
	readonly admit: (
		input: SessionInboxSubmitInput,
		options: { readonly project: CommitAndSignalProject },
	) => Effect.Effect<Effect.Effect<void, SessionInboxError>, SessionInboxError>;
	/** Remove a queued input before it is sent; restoreTo returns its attachments, and its text with
	 *  restoreText (the browser restores the text itself when the user takes the message back). */
	readonly cancel: (
		target: SessionInboxTarget & {
			readonly restoreTo?: InputDraftKey;
			readonly restoreText?: boolean;
		},
	) => Effect.Effect<SessionInboxOutcome, SessionInboxError>;
	/** Hand a queued input off now: a steer on a busy session, else the next
	 *  turn. With interrupt, stop the running turn and send this input next. */
	readonly sendNow: (
		target: SessionInboxTarget & { readonly interrupt?: boolean },
	) => Effect.Effect<SessionInboxOutcome, SessionInboxError>;
	/**
	 * Inside a failed launch's ending commit, Cancel every queued input and restore its text
	 * and attachments to the draft the launch came from. Returns the publication.
	 */
	readonly returnQueued: (
		sessionId: string,
		to: InputDraftKey,
		options: { readonly project: CommitAndSignalProject },
	) => Effect.Effect<Effect.Effect<void>, SessionInboxError>;
	/** The provider has declined this input and can no longer deliver it. */
	readonly steerDeclined: (
		sessionId: string,
		inputId: string,
	) => Effect.Effect<void, SqlError | ClaudeEventPersistFailure>;
	/** Lands a started head move, then admits its resend, under one permit (82tn.51). */
	readonly landHeadMove: (
		sessionId: string,
		move: EventPayloadMap["head.move_started"],
	) => Effect.Effect<void, SessionInboxError>;
	/** Start draining once the project's providers are registered and recovered. */
	readonly start: Effect.Effect<void>;
}

export class SessionInboxTag extends Context.Service<
	SessionInboxTag,
	SessionInbox
>()("SessionInbox") {}

// A send that needs a new native process first closes the old one under this id.
const CLOSE_PREFIX = "inbox-close:";

// A drained handoff has no requesting client.
const DRAINED = { clientId: "" } as const;

const decodeRequest = Schema.decodeUnknownEffect(
	Schema.fromJsonString(InputRequestSchema),
);

/** The session an input was admitted to, queued or already sent; a retry of it is that same send. */
export const inputSessionId = (inputId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) => sql<{ session_id: string }>`
			SELECT session_id FROM pending_inputs WHERE input_id = ${inputId}
			UNION ALL
			SELECT session_id FROM messages WHERE input_id = ${inputId} OR id = ${inputId}
			LIMIT 1`,
	).pipe(Effect.map(([known]) => known?.session_id));

export const SessionInboxLive = Layer.effect(
	SessionInboxTag,
	Effect.gen(function* () {
		const accounts = yield* AccountDirectory;
		const sql = yield* SqlClient.SqlClient;
		const eventStore = yield* EventStoreEffectTag;
		const read = yield* ReadQueryEffectTag;
		const persist = yield* ClaudeEventPersistEffectTag;
		const drafts = yield* InputDraftsTag;
		const providerTurnService = yield* ProviderTurnServiceTag;
		const registry = Option.getOrUndefined(
			yield* Effect.serviceOption(ProviderRegistryTag),
		);
		const overrides = yield* OverridesStateTag;
		const bus = yield* SessionEventBusTag;
		const titles = yield* SessionTitleServiceTag;
		const log = yield* LoggerTag;
		const usage = yield* Usage;
		const continuation = yield* ContinuationTag;
		const engine = Option.getOrUndefined(
			yield* Effect.serviceOption(OrchestrationEngineTag),
		);
		const continuationContext =
			yield* Effect.context<
				Effect.Services<ReturnType<Continuation["requestContinuation"]>>
			>();
		const moveContext =
			yield* Effect.context<
				Effect.Services<ReturnType<typeof finishHeadMove>>
			>();
		const newWorktreeContext =
			yield* Effect.context<
				Effect.Services<ReturnType<typeof startNewWorktree>>
			>();
		const scope = yield* Effect.scope;
		const owners = yield* Effect.serviceOption(OwnerScopes);
		// Sessions whose New worktree attempt is running, so a drain starts each once.
		const startingNewWorktree = new Set<string>();
		// The daemon holds the permits, so two generations of one project share them.
		// Queued and held inputs stay in pending_inputs (CONTRACT.md 5865, D57); only
		// the per-session permit moves to the daemon.
		const { serialised } = yield* DaemonTurns;
		const commitAndSignal = yield* makeCommitAndSignal;

		const readView = (sessionId: string, inputId?: string) =>
			Effect.gen(function* () {
				const rows = yield* sql<{
					input_id: string;
					state: "queued" | "steering";
					request: string;
				}>`SELECT input_id, state, request FROM pending_inputs
					WHERE session_id = ${sessionId} AND state IN ('queued', 'steering')
					ORDER BY admitted_at, rowid`;
				const queued = yield* Effect.forEach(
					rows.filter((row) => row.state === "queued"),
					(row) =>
						decodeRequest(row.request).pipe(
							Effect.orDie,
							Effect.map((request) => ({ inputId: row.input_id, request })),
						),
				);
				const inboxState = yield* read.readInboxState(sessionId);
				const [facts] = yield* sql<{
					run_active: number | null;
					provider: string | null;
					limited: number;
					scheduled: number;
					prompt_open: number;
					limit_recovery: string | null;
					model_id: string | null;
					interrupt_requested: string | null;
					running: string | null;
					closing: number;
					head_moving: number;
					preparing: number | null;
					new_worktree: NewWorktree["state"] | null;
					ledger_active: number;
				}>`WITH latest_run AS (${inboxRunStatusQuery(sql, sessionId)}) SELECT
					(SELECT status IN ('pending', 'running') FROM latest_run) AS run_active,
					(SELECT provider FROM sessions WHERE id = ${sessionId}) AS provider,
					(SELECT limit_recovery FROM sessions WHERE id = ${sessionId}) AS limit_recovery,
					(SELECT model_id FROM sessions WHERE id = ${sessionId}) AS model_id,
					(SELECT json_extract(limit_recovery, '$.cutOffMessageId') IS NOT NULL
						FROM sessions WHERE id = ${sessionId}) AS limited,
					(SELECT json_extract(limit_recovery, '$.scheduledAt') IS NOT NULL
						AND NOT json_extract(limit_recovery, '$.continued')
						FROM sessions WHERE id = ${sessionId}) AS scheduled,
					EXISTS (SELECT 1 FROM pending_approvals
						WHERE session_id = ${sessionId} AND status = 'pending'
							AND (type <> 'question' OR COALESCE(json_extract(details, '$.delivery'), '') <> 'async')) AS prompt_open,
					(SELECT pending.input_id FROM pending_inputs pending
						WHERE pending.session_id = ${sessionId} AND pending.state = 'queued'
						AND EXISTS (SELECT 1 FROM events
							WHERE events.session_id = pending.session_id
							AND events.type = 'input.interrupt_requested'
							AND json_extract(events.data, '$.inputId') = pending.input_id)
						ORDER BY pending.admitted_at, pending.rowid LIMIT 1) AS interrupt_requested,
					(SELECT pending.request FROM provider_command_outbox outbox
						JOIN pending_inputs pending ON pending.input_id = outbox.command_id
						WHERE outbox.session_id = ${sessionId}
						AND outbox.effect_type = 'send_turn'
						ORDER BY outbox.request_sequence DESC LIMIT 1) AS running,
					EXISTS (SELECT 1 FROM provider_command_outbox
						WHERE session_id = ${sessionId} AND effect_type = 'end_session'
						AND command_id LIKE ${`${CLOSE_PREFIX}%`}
						AND status IN ('held', 'pending', 'running', 'retryable_failed')) AS closing,
					${headMoveInProgress(sql, sessionId)} AS head_moving,
					(SELECT launch_started_at IS NOT NULL AND launch_ready_at IS NULL
						FROM sessions WHERE id = ${sessionId}) AS preparing,
					(SELECT json_extract(new_worktree, '$.state')
						FROM sessions WHERE id = ${sessionId}) AS new_worktree,
					EXISTS (SELECT 1 FROM run_ledger_sessions
						WHERE session_id = ${sessionId} AND active_run_id IS NOT NULL) AS ledger_active`;
				const known =
					inputId !== undefined &&
					(yield* inputSessionId(inputId).pipe(
						Effect.provideService(SqlClient.SqlClient, sql),
					)) !== undefined;
				const running =
					facts?.running == null
						? undefined
						: yield* decodeRequest(facts.running).pipe(Effect.orDie);
				const account = facts?.provider
					? yield* accounts
							.resolve({ _tag: "Id", id: facts.provider })
							.pipe(Effect.option)
					: Option.none<Account>();
				const reading = Option.isSome(account)
					? yield* usage.latest(account.value.id)
					: undefined;
				const recovery =
					facts?.limit_recovery == null
						? undefined
						: yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(LimitRecoverySchema),
							)(facts.limit_recovery).pipe(Effect.orDie);
				const limit = accountLimit({
					asker: "user",
					modelId: facts?.model_id ?? undefined,
					...(reading === undefined ? {} : { reading }),
					...(recovery === undefined ? {} : { recovery }),
					now: yield* Clock.currentTimeMillis,
				});
				const fences = providerTurnService.turnFences(sessionId);
				// A Claude wake-up turn is a ledger wake Run with no provider run.
				const turnInFlight =
					Option.isSome(account) &&
					account.value.driver === "claude" &&
					facts?.ledger_active === 1;
				return {
					provider: facts?.provider ?? undefined,
					queued,
					interruptRequested: queued.find(
						(input) => input.inputId === facts?.interrupt_requested,
					),
					steering: rows.some((row) => row.state === "steering"),
					busy:
						turnInFlight ||
						fences.stopping ||
						fences.switching ||
						facts?.run_active === 1,
					stopping: fences.stopping,
					switching: fences.switching,
					closing: facts?.closing === 1,
					headMoving: facts?.head_moving === 1,
					preparing: facts?.preparing === 1,
					newWorktree: facts?.new_worktree ?? undefined,
					stoppedSinceHandoff: inboxState?.paused === true,
					limited: facts?.limited === 1,
					usageResetsAt:
						limit.kind === "wait-until" ? limit.until / 1_000 : undefined,
					scheduled: facts?.scheduled === 1,
					known,
					providerSteers: providerSteers(Option.getOrUndefined(account)),
					promptOpen: facts?.prompt_open === 1,
					running,
				} satisfies InboxView;
			});

		const steerDeclined = (
			sessionId: string,
			inputId: string,
			sentEventId?: string,
		) =>
			serialised(sessionId)(
				Effect.gen(function* () {
					const [pending] = yield* sql<{
						sent_sequence: number;
					}>`SELECT (SELECT MAX(sequence) FROM events WHERE session_id = ${sessionId}
						AND type = 'input.sent' AND json_extract(data, '$.inputId') = ${inputId}) AS sent_sequence FROM pending_inputs
						WHERE session_id = ${sessionId} AND input_id = ${inputId} AND state = 'steering'
						AND NOT EXISTS (SELECT 1 FROM messages WHERE input_id = ${inputId})
						AND (${sentEventId ?? null} IS NULL OR (SELECT event_id FROM events
							WHERE session_id = ${sessionId} AND type = 'input.sent'
							AND json_extract(data, '$.inputId') = ${inputId}
							ORDER BY sequence DESC LIMIT 1) = ${sentEventId ?? null})`;
					if (!pending) return;
					yield* persist.persistEvent(
						canonicalEvent("input.requeued", sessionId, {
							sessionId,
							inputId,
							sentSequence: pending.sent_sequence,
							reason: "declined",
						}),
					);
				}),
			);

		// Reservations whose Stop this daemon already issued; drain re-aborts any
		// other reservation it finds behind a running turn (one left by a restart).
		const stopIssued = new Set<string>();
		const stop = (sessionId: string, clientId: string, inputId: string) =>
			Effect.sync(() => stopIssued.add(inputId)).pipe(
				Effect.andThen(
					providerTurnService.beginStop({
						clientId,
						sessionId,
						// The input id is reserved for its later send_turn receipt.
						commandId: `inbox-stop:${inputId}`,
					}),
				),
				// A refusal is this caller's to report; the worker reports a later failure.
				// Run now's events already persisted, so a refusal must not fail the commit.
				Effect.catch((error) =>
					Effect.sync(() =>
						log.warn(
							`session=${sessionId} inbox Stop inbox-stop:${inputId} refused: ${formatErrorDetail(error)}`,
						),
					),
				),
				Effect.asVoid,
			);

		const resolveAccount = (id: string | undefined) =>
			id === undefined
				? Effect.succeed(undefined)
				: accounts
						.resolve({ _tag: "Id", id })
						.pipe(Effect.option, Effect.map(Option.getOrUndefined));

		// A login-folder edit on the same account still refuses while the runner is busy. A switch
		// to another account is admitted; its send closes the old process first (closesFirst).
		const admits = (sessionId: string, provider: string | undefined) =>
			resolveAccount(provider).pipe(
				Effect.flatMap((account) =>
					assertSessionRunnerAvailable(sessionId, registry, account),
				),
				Effect.catchTag("AccountSwitchBusy", (busy) =>
					busy.fromAccountId === busy.toAccountId
						? Effect.fail(busy)
						: assertSessionRunnerAvailable(sessionId, registry),
				),
			);

		// 8.4 (2870-2899): a send that needs a new native process ends the old one and its
		// background work, so it closes that process first through the gate, which holds the close
		// behind the user's confirm while tasks are live or unknown. True while the send must wait.
		const closesFirst = (
			sessionId: string,
			{ inputId, request }: { inputId: string; request: InputRequest },
			provider?: string,
		) =>
			Effect.gen(function* () {
				const commandId = `${CLOSE_PREFIX}${inputId}`;
				const closeStatus = sql<{ status: string }>`SELECT status
					FROM provider_command_outbox WHERE command_id = ${commandId}`.pipe(
					Effect.map(([row]) => row?.status),
				);
				const waits = (status: string | undefined) =>
					status !== undefined &&
					!["completed", "failed", "cancelled"].includes(status);
				const earlier = yield* closeStatus;
				// One close per send: once it settles, the send goes as it would have.
				if (earlier !== undefined) return waits(earlier);
				const account = yield* resolveAccount(provider);
				if (!account || !engine) return false;
				const instance = registry?.getInstance(account.driver);
				if (!(instance instanceof RunnerProviderInstance)) return false;
				const native = yield* instance.getNativeSessionEffect(sessionId);
				if (!native) return false;
				// A switch to another account of the same driver needs a fresh process while the old
				// one is not quiet.
				const block = yield* instance.getAccountSwitchBlockEffect(
					sessionId,
					account,
				);
				if (!block || block.fromAccountId === block.toAccountId) {
					// An agent change or a head move the provider has not heard of replaces the query too
					// (82tn.51); with no tasks at risk it keeps its in-place restart, so only tasks live or
					// unknown send it through the close.
					const owed = yield* readOwedRealignment(sql, sessionId);
					if (request.agent === native.agent && !owed?.rewind) return false;
					const ledger = yield* loadLedger(sessionId).pipe(
						Effect.provideService(SqlClient.SqlClient, sql),
					);
					if (!ledger || closeConfirm(ledger.state, undefined) === undefined)
						return false;
				}
				const previous = yield* resolveAccount(native.instanceId);
				// Without tasks at risk the close runs now and the send follows it.
				yield* engine
					.dispatchEffect({
						type: "end_session",
						commandId,
						sessionId,
						targetProviderId: native.instanceId,
						...(previous ? { account: previous } : {}),
					})
					.pipe(
						Effect.catch((error) =>
							Effect.sync(() =>
								log.warn(
									`session=${sessionId} close before send ${commandId} failed: ${formatErrorDetail(error)}`,
								),
							),
						),
					);
				return waits(yield* closeStatus);
			});

		const canonical = (sessionId: string, events: readonly InboxEvent[]) =>
			Effect.map(
				sql<{ provider: string }>`
					SELECT provider FROM sessions WHERE id = ${sessionId}`,
				([row]) => ({
					provider: row?.provider,
					events: events.map((event) =>
						canonicalEvent(event.type, sessionId, event.data, {
							...(row ? { provider: row.provider } : {}),
						}),
					),
				}),
			);

		// One decision's writes inside a commit, its draft's first. No events, no writes.
		const record =
			(events: readonly CanonicalEvent[], draft?: DraftJoin) =>
			(project: CommitAndSignalProject) =>
				events.length === 0
					? Effect.succeed(Effect.void)
					: Effect.gen(function* () {
							const publish = draft ? yield* draft(project) : Effect.void;
							yield* persist.persistEvents(events, { project });
							return publish;
						});
		const recordAlone = (
			events: readonly CanonicalEvent[],
			draft?: DraftJoin,
		) =>
			events.length === 0
				? Effect.void
				: commitAndSignal
						.write(record(events, draft))
						.pipe(Effect.flatten, Effect.uninterruptible);

		const commit = (
			sessionId: string,
			decision: InboxDecision,
			delivery: Pick<SessionInboxSubmitInput, "clientId">,
			draft?: DraftJoin,
		) =>
			Effect.gen(function* () {
				if (decision._tag === "Rejected") return;
				const { provider, events } = yield* canonical(
					sessionId,
					decision.events,
				);
				for (const event of decision.events)
					if (event.type === "input.sent" || event.type === "input.cancelled")
						stopIssued.delete(event.data.inputId);
				const { handoff } = decision;
				if (!handoff) {
					yield* recordAlone(events, draft);
					const reserved = decision.events.find(
						(event) => event.type === "input.interrupt_requested",
					);
					if (decision.interrupt && reserved)
						yield* stop(sessionId, delivery.clientId, reserved.data.inputId);
					return;
				}
				const wasQueued = !decision.events.some(
					(event) =>
						event.type === "input.admitted" &&
						event.data.inputId === handoff.inputId,
				);
				// The send stays queued behind its close; Close now drains it, dismiss returns it.
				if (
					!decision.steer &&
					(yield* closesFirst(sessionId, handoff, provider))
				) {
					yield* recordAlone(
						events.filter((event) => event.type !== "input.sent"),
						draft,
					);
					return;
				}
				// input.sent commits with the handoff's send_turn outbox row.
				const { request } = handoff;
				yield* providerTurnService
					.sendTurn({
						clientId: delivery.clientId,
						commandId: handoff.inputId,
						sessionId,
						text: request.text,
						...(request.images ? { images: request.images } : {}),
						...(request.model ? { model: request.model } : {}),
						...(request.agent ? { agent: request.agent } : {}),
						...(request.variant ? { variant: request.variant } : {}),
						...(request.contextWindow
							? { contextWindow: request.contextWindow }
							: {}),
						...(decision.steer ? { steer: true } : {}),
						onSteerDeclined: steerDeclined(
							sessionId,
							handoff.inputId,
							events.find((event) => event.type === "input.sent")?.eventId,
						),
						events,
						...(draft ? { alongside: draft } : {}),
					})
					.pipe(Effect.provideService(OverridesStateTag, overrides));
				// An unplaced failed handoff remains queued. Record it once so it
				// pauses the remaining queue instead of retrying on every advance.
				if (!wasQueued) return;
				const [unsent] = yield* sql<{ n: number }>`SELECT 1 AS n
					FROM pending_inputs WHERE input_id = ${handoff.inputId} AND state = 'queued'`;
				if (!unsent) return;
				log.warn(
					`session=${sessionId} input=${handoff.inputId} queued handoff failed before it was sent; pausing the queue`,
				);
				yield* persist.persistUserMessage(sessionId, request.text, {
					messageId: handoff.inputId,
					inputId: handoff.inputId,
					...(provider ? { provider } : {}),
					...(request.images ? { images: request.images } : {}),
					failure: { message: "This queued message could not be sent" },
				});
			});

		// Input ids are unique across sessions. Only coalesce requests while the
		// original Run now is active; ordinary Stop and steering keep their policy.
		const runNowInFlight = new Set<string>();
		const act =
			(command: "Cancel" | "SendNow") =>
			(
				target: SessionInboxTarget & {
					readonly interrupt?: boolean;
					readonly restoreTo?: InputDraftKey;
					readonly restoreText?: boolean;
				},
			) =>
				Effect.gen(function* () {
					const runNow = command === "SendNow" && target.interrupt;
					if (runNow && runNowInFlight.has(target.inputId))
						return "accepted" as const;
					if (runNow) runNowInFlight.add(target.inputId);
					return yield* serialised(target.sessionId)(
						Effect.gen(function* () {
							const view = yield* readView(target.sessionId);
							if (command === "SendNow")
								yield* admits(target.sessionId, view.provider);
							const decision = decideInbox(target.sessionId, view, {
								_tag: command,
								inputId: target.inputId,
								...(runNow ? { interrupt: true } : {}),
							});
							const request = view.queued.find(
								(item) => item.inputId === target.inputId,
							)?.request;
							const { restoreTo } = target;
							yield* commit(
								target.sessionId,
								decision,
								decision._tag === "Accepted" &&
									decision.handoff &&
									decision.handoff.inputId !== target.inputId
									? DRAINED
									: target,
								command === "Cancel" &&
									restoreTo &&
									decision._tag === "Accepted"
									? (project) =>
											drafts.restore(
												restoreTo,
												target.inputId,
												request?.images ?? [],
												target.restoreText ? request?.text : undefined,
												undefined,
												{ project },
											)
									: undefined,
							);
							return decision;
						}),
					).pipe(
						Effect.map((decision) =>
							decision._tag === "Rejected"
								? decision.reason
								: ("accepted" as const),
						),
						Effect.ensuring(
							Effect.sync(() => {
								if (runNow) runNowInFlight.delete(target.inputId);
							}),
						),
					);
				});

		// Git work runs off the drain permit, in the session's Owner Scope, so a delete or the
		// project's close stops the attempt and undoes it.
		const startPendingNewWorktree = (sessionId: string) =>
			Effect.suspend(() => {
				if (startingNewWorktree.has(sessionId)) return Effect.void;
				startingNewWorktree.add(sessionId);
				const finished = Effect.sync(() =>
					startingNewWorktree.delete(sessionId),
				);
				const run = startNewWorktree(sessionId).pipe(
					Effect.provide(newWorktreeContext),
					Effect.catchCause((cause) =>
						Effect.sync(() =>
							log.warn(`session=${sessionId} New worktree failed: ${cause}`),
						),
					),
					Effect.ensuring(finished),
				);
				if (Option.isNone(owners))
					return Effect.asVoid(Effect.forkIn(run, scope));
				return owners.value.sessionScope(sessionId).pipe(
					Effect.flatMap((owner) =>
						owner.acquire<unknown, never, never>(
							Effect.forkScoped(Effect.interruptible(run), {
								uninterruptible: "inherit",
							}),
						),
					),
					// Closed: the session is gone, and its request with it.
					Effect.catchTag("OwnerScopeClosedError", () => finished),
					Effect.catch((error) =>
						Effect.sync(() =>
							log.warn(
								`session=${sessionId} New worktree starts without a session owner: ${error}`,
							),
						).pipe(Effect.andThen(Effect.forkIn(run, scope))),
					),
					Effect.asVoid,
				);
			});

		const drain = (sessionId: string) =>
			serialised(sessionId)(
				Effect.gen(function* () {
					const view = yield* readView(sessionId);
					// A requested New worktree starts once the session is idle, and the
					// view read before it starts keeps this drain's inputs held for it.
					if (view.newWorktree === "pending" && !view.busy && !view.preparing)
						yield* startPendingNewWorktree(sessionId);
					if (view.queued.length === 0) return;
					const reserved = view.interruptRequested;
					if (
						reserved &&
						view.busy &&
						!view.stopping &&
						!stopIssued.has(reserved.inputId)
					)
						yield* stop(sessionId, DRAINED.clientId, reserved.inputId);
					yield* commit(
						sessionId,
						decideInbox(sessionId, view, { _tag: "Drain" }),
						DRAINED,
					);
				}),
			).pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() =>
						log.warn(`session=${sessionId} inbox drain failed: ${cause}`),
					),
				),
			);

		const drainSessions = (sessionIds?: readonly string[]) =>
			Effect.gen(function* () {
				const rows = yield* sql<{ session_id: string }>`
					SELECT DISTINCT pending.session_id FROM pending_inputs pending
					JOIN sessions ON sessions.id = pending.session_id
					WHERE pending.state = 'queued' AND sessions.project_id = ${eventStore.projectId}
					UNION
					SELECT id FROM sessions WHERE project_id = ${eventStore.projectId}
						AND new_worktree IS NOT NULL
						AND json_extract(new_worktree, '$.state') = 'pending'`;
				const wanted = sessionIds && new Set(sessionIds);
				yield* Effect.forEach(
					rows.filter((row) => !wanted || wanted.has(row.session_id)),
					(row) => drain(row.session_id),
					{ discard: true },
				);
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() => log.warn(`inbox drain sweep failed: ${cause}`)),
				),
			);

		// Subscribe before the startup sweep so no advance or fence lift falls
		// between them. A dropped advance may have named any session, so it
		// sweeps them all.
		// Nothing drains before start: a handoff before the providers are
		// registered would fail and pause a queue for no reason.
		const advances = yield* bus.subscribeAdvances();
		const lifts = yield* providerTurnService.fenceLifts;
		const ready = yield* Deferred.make<void>();
		yield* Effect.forkScoped(
			Deferred.await(ready).pipe(
				Effect.andThen(
					requeueFailedSteers(sql, persist).pipe(
						Effect.catchCause((cause) =>
							Effect.sync(() => log.warn(`inbox recovery failed: ${cause}`)),
						),
					),
				),
				// A head move whose daemon died between its start and its landing lands now, before
				// any send queued behind it drains (82tn.49, ADR-0014).
				Effect.andThen(
					danglingHeadMoves(eventStore.projectId).pipe(
						Effect.flatMap((moves) =>
							Effect.forEach(
								moves,
								({ sessionId, move }) =>
									serialised(sessionId)(landHeld(sessionId, move)),
								{ discard: true },
							),
						),
						Effect.catchCause((cause) =>
							Effect.sync(() =>
								log.warn(`head move roll-forward failed: ${cause}`),
							),
						),
					),
				),
				Effect.andThen(drainSessions()),
				Effect.andThen(
					Stream.runForEach(
						Stream.merge(
							Stream.map(advances, (advance) =>
								advance.dropped
									? drainSessions()
									: advanceTouchesScope(advance, {
												projectIds: [eventStore.projectId],
											}) && advance.sessionIds.length > 0
										? drainSessions(advance.sessionIds)
										: Effect.void,
							),
							Stream.map(lifts, (sessionId) => drainSessions([sessionId])),
						),
						(drain) => drain,
					),
				),
			),
			{ uninterruptible: "inherit" },
		);

		// An input queued behind its account's known reset asks for that reset, after its commit.
		const requestReset = (
			sessionId: string,
			view: InboxView,
			decision: Extract<InboxDecision, { _tag: "Accepted" }>,
		) =>
			!decision.handoff &&
			decision.events.length > 0 &&
			view.usageResetsAt !== undefined &&
			!view.scheduled &&
			view.provider !== undefined
				? continuation
						.requestContinuation(sessionId, {
							instanceId: view.provider,
							expectedInstanceId: view.provider,
							reason: "reset",
							at: view.usageResetsAt,
							onlyIfUnscheduled: true,
						})
						.pipe(Effect.provide(continuationContext))
				: Effect.void;

		// The request with its draft's attachments taken, and their hashes.
		const takeDraft = (input: SessionInboxSubmitInput) =>
			Effect.gen(function* () {
				if (!input.draft) return { request: input.request, hashes: [] };
				const { refs, reviewContext, hashes } = yield* drafts.takeForSend(
					input.draft.key,
					input.draft.attachmentIds,
				);
				const request = {
					...input.request,
					...(refs.length > 0 && {
						images: [...(input.request.images ?? []), ...refs],
					}),
					...(reviewContext && {
						text: [input.request.text, reviewContext]
							.filter(Boolean)
							.join("\n\n"),
					}),
				};
				return { request, hashes };
			});

		// The one Submit decision, with the draft write that joins its commit.
		const decideSubmit = (
			input: SessionInboxSubmitInput & { ahead?: boolean },
		) =>
			Effect.gen(function* () {
				const view = yield* readView(input.sessionId, input.inputId);
				if (view.known)
					return {
						view,
						decision: { _tag: "Accepted", events: [] } as InboxDecision,
					};
				// Busy and approval-blocked inputs may never reach runner execution.
				yield* admits(input.sessionId, view.provider);
				const { request, hashes } = yield* takeDraft(input);
				const decision = decideInbox(input.sessionId, view, {
					_tag: "Submit",
					inputId: input.inputId,
					delivery: input.delivery,
					request,
					...(input.ahead && { ahead: true }),
				});
				const { draft } = input;
				// Submit is only refused as a steer: a known id is accepted.
				if (decision._tag === "Rejected" || !draft) return { view, decision };
				const send: DraftJoin = (project) =>
					drafts.send(
						draft.key,
						input.sessionId,
						draft.text ?? input.request.text,
						draft.attachmentIds,
						hashes,
						{ project },
					);
				return { view, decision, draft: send };
			});

		// A placeholder-titled session is named from the first input it admits, even while preparing.
		const titleOnAdmission = (sessionId: string, decision: InboxDecision) =>
			Effect.gen(function* () {
				const admitted =
					decision._tag === "Accepted"
						? decision.events.find((event) => event.type === "input.admitted")
						: undefined;
				if (admitted?.type !== "input.admitted" || admitted.data.continuation)
					return;
				const [row] = yield* sql<{ title: string }>`
					SELECT title FROM sessions WHERE id = ${sessionId}`;
				if (row && isPlaceholderTitle(row.title))
					yield* titles.titleFromMessage({
						sessionId,
						message: admitted.data.request.text,
					});
			}).pipe(
				Effect.catch((error) =>
					Effect.sync(() =>
						log.warn(
							`session=${sessionId} title on admission failed: ${formatErrorDetail(error)}`,
						),
					),
				),
			);

		const submitHeld = (input: SessionInboxSubmitInput & { ahead?: boolean }) =>
			Effect.gen(function* () {
				const { view, decision, draft } = yield* decideSubmit(input);
				if (view.known || decision._tag === "Rejected") return decision;
				const delayMs =
					process.env["NODE_ENV"] === "test"
						? Number(process.env["CONDUIT_TEST_DRAFT_SEND_BEFORE_COMMIT_MS"])
						: 0;
				if (draft && Number.isFinite(delayMs) && delayMs > 0) {
					log.info(`draft-send-before-commit:${input.inputId}`);
					yield* Effect.sleep(delayMs);
				}
				// A queued input handed off ahead of this one has no requesting client.
				const own = decision.handoff?.inputId === input.inputId;
				yield* commit(input.sessionId, decision, own ? input : DRAINED, draft);
				yield* titleOnAdmission(input.sessionId, decision);
				yield* requestReset(input.sessionId, view, decision);
				return decision;
			});

		// 82tn.51: the resend's id comes from the move, so a retry or recovery admits it once.
		const landHeld = (
			sessionId: string,
			move: EventPayloadMap["head.move_started"],
		) =>
			Effect.gen(function* () {
				yield* finishHeadMove(sessionId, move).pipe(
					Effect.provide(moveContext),
				);
				if (move.resend)
					yield* submitHeld({
						clientId: DRAINED.clientId,
						sessionId,
						inputId: resendInputId(move.moveId),
						delivery: "queue",
						request: move.resend,
						ahead: true,
					});
			});

		return {
			// No session permit: it precedes the commit permit the caller holds, and
			// nothing else reaches a session before the commit that creates it lands.
			admit: (input, { project }) =>
				Effect.gen(function* () {
					const { view, decision, draft } = yield* decideSubmit(input);
					if (decision._tag === "Rejected") return Effect.void;
					const { events } = yield* canonical(
						input.sessionId,
						decision.events.filter((event) => event.type !== "input.sent"),
					);
					const publish = yield* record(events, draft)(project);
					return Effect.andThen(
						publish,
						Effect.andThen(
							titleOnAdmission(input.sessionId, decision),
							serialised(input.sessionId)(
								requestReset(input.sessionId, view, decision),
							),
						),
					);
				}),
			// No session permit, as admit: the ending holds the commit permit the session permit precedes.
			returnQueued: (sessionId, to, { project }) =>
				Effect.gen(function* () {
					const view = yield* readView(sessionId);
					// Newest first, so each restore lands ahead of the next and the text reads in order.
					const published = yield* Effect.forEach(
						[...view.queued].reverse(),
						({ inputId, request }) =>
							Effect.gen(function* () {
								const decision = decideInbox(sessionId, view, {
									_tag: "Cancel",
									inputId,
								});
								if (decision._tag === "Rejected") return Effect.void;
								const { events } = yield* canonical(sessionId, decision.events);
								return yield* record(events, (joined) =>
									drafts.restore(
										to,
										inputId,
										request.images ?? [],
										request.text,
										undefined,
										{ project: joined },
									),
								)(project);
							}),
					);
					return Effect.all(published, { discard: true });
				}),
			withSession: (sessionId, effect) => serialised(sessionId)(effect),
			landHeadMove: (sessionId, move) =>
				serialised(sessionId)(landHeld(sessionId, move)),
			start: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
			cancel: act("Cancel"),
			sendNow: act("SendNow"),
			steerDeclined,
			submit: (input) =>
				serialised(input.sessionId)(submitHeld(input)).pipe(
					Effect.map((decision) =>
						decision._tag === "Rejected" &&
						decision.reason !== "already_started"
							? { refused: decision.reason }
							: {
									handedOff:
										decision._tag === "Accepted" &&
										decision.handoff?.inputId === input.inputId,
								},
					),
				),
		} satisfies SessionInbox;
	}),
);
