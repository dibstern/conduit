// One pipeline for every session mutation: append the canonical event, project
// it strictly, then sync upstream best-effort.
//
// Before this module each mutating method picked its own backends: rename wrote
// the event store AND OpenCode, delete wrote OpenCode only, create wrote
// OpenCode only. listSessions has always read the SQLite read model, so a
// mutation that skipped the event store simply never reached the UI — which is
// how deleted sessions reappeared in the sidebar.
//
// See docs/adr/0004-session-mutations-are-canonical-events.md.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { type Cause, type Context, Data, Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Account } from "../../../contracts/account.js";
import {
	SessionBusy,
	type SessionRefusal,
} from "../../../contracts/limit-recovery.js";
import {
	type KnownProviderDriverKind,
	PROVIDER_DRIVERS,
} from "../../../contracts/provider-instance.js";
import { sessionCreatedLineage } from "../../../contracts/session-ref.js";
import {
	type AutoTitleSource,
	UNTITLED_SESSION_TITLE,
} from "../../../contracts/session-title.js";
import { DEFAULT_CONFIG_DIR } from "../../../env.js";
import type { OpenCodeAPI } from "../../../instance/opencode-api.js";
import { ClaudeEventPersistEffectTag } from "../../../persistence/effect/claude-event-persist-effect.js";
import {
	type CommitAndSignalProject,
	makeCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { ProjectionRunnerEffectTag } from "../../../persistence/effect/projection-runner-effect.js";
import {
	type NativeThread,
	ProviderStateEffectTag,
} from "../../../persistence/effect/provider-state-effect.js";
import { ReadQueryEffectTag } from "../../../persistence/effect/read-query-effect.js";
import { loadLedgerView } from "../../../persistence/effect/run-ledger-store.js";
import { isSessionDeleted } from "../../../persistence/effect/session-seeder-effect.js";
import { readSessionWorktreeOwnershipSnapshot } from "../../../persistence/effect/session-worktree-ownership.js";
import {
	canonicalEvent,
	type EventPayloadMap,
} from "../../../persistence/events.js";
import {
	type ForkRefusal,
	readForkSource,
	readSideThreadForkBoundary,
} from "../../../persistence/fork-history.js";
import { sameClaudeLogin } from "../../../provider/claude/claude-sdk-env.js";
import {
	CLAUDE_FORK_SOURCE_KEY,
	CLAUDE_FRESH_START_KEY,
} from "../../../provider/claude/claude-session-fork.js";
import { prepareCodexAccount } from "../../../provider/codex/codex-home.js";
import { resolveCodexForkSource } from "../../../provider/codex/codex-native-history.js";
import { writeCodexSessionIdentity } from "../../../provider/codex/codex-session-store.js";
import { codexUpstreamAdapter } from "../../../provider/codex/codex-session-upstream.js";
import { cursorUpstreamAdapter } from "../../../provider/cursor/cursor-session-upstream.js";
import { renderForkDigest } from "../../../provider/fork-digest.js";
import { openCodeForkSeedMessageId } from "../../../provider/opencode/opencode-input-message-id.js";
import { sideThreadPermissionRules } from "../../../provider/opencode-provider-instance.js";
import {
	PickRequired,
	type TurnSettings,
} from "../../../provider/turn-settings.js";
import { storedWorkingDirectory } from "../../../session/session-workspace.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { assertNever } from "../../../utils.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { OpenCodeInstancesTag } from "../../daemon/Services/opencode-instances-service.js";
import { OpenCodeSessionIds } from "../../daemon/Services/opencode-session-ids.js";
import { ProviderAdapters } from "../../daemon/Services/provider-adapters.js";
import { OpenCodeAPITag } from "../../provider/Services/opencode-api-service.js";
import type { DraftChange } from "./input-drafts.js";
import { OpenCodeSessionCreationGateTag } from "./opencode-runtime-ingress-service.js";
import { ConfigTag, LoggerTag } from "./services.js";
import { inheritRead, markSeen } from "./session-attention.js";
import type { ProjectSessionManagerParts } from "./session-manager-service.js";
import {
	OverridesStateTag,
	setPermissionMode,
} from "./session-overrides-state.js";
import {
	loadServerSessionPick,
	resolveServerSessionPick,
	sessionPickEvents,
	storedSessionPick,
} from "./session-pick.js";
import { SessionWorkspaceTag } from "./session-workspace.js";
import { inheritSurfacingMarks } from "./surfacing-feedback.js";

export const SIDE_THREAD_TITLE_MAX_LENGTH = 120;

export type SessionPlacement =
	| { parentId?: never; forkedFrom?: never; sideThread?: false }
	| { parentId: string; forkedFrom?: never; sideThread?: false }
	| { parentId?: never; forkedFrom: string; sideThread?: false }
	| { parentId: string; forkedFrom: string; sideThread: true };

export const forkPlacement = (
	sourceId: string,
	sideThread: boolean,
): Extract<SessionPlacement, { forkedFrom: string }> =>
	sideThread
		? { parentId: sourceId, forkedFrom: sourceId, sideThread: true }
		: { forkedFrom: sourceId };

const sideThreadTitle = (question: string) =>
	normalizeSessionTitle(question)
		.slice(0, SIDE_THREAD_TITLE_MAX_LENGTH)
		.trimEnd();

export class SessionCommandError extends Data.TaggedError(
	"SessionCommandError",
)<{
	readonly operation: string;
	readonly cause: unknown;
	readonly message?: string;
}> {}

/**
 * What a head move, fork or provider switch is admitted against (82tn.49). The CONTRACT names no
 * admission for these (gap, reported); the nearest reading is 8.1 (CONTRACT.md 2734): the
 * foreground is the ledger's active Run and SessionActivity's open prompts, and queued input is
 * main's `pending_inputs` (CONTRACT.md 5865, D57).
 */
export interface SessionCommandFacts {
	/** The ledger's active Run, SessionActivity's foreground. Background work never counts (1B). */
	readonly runActive: boolean;
	/** The ledger's Pending interactions, or the row's open prompts SessionActivity reads (3.10 folds no Codex prompt). */
	readonly interactionPending: boolean;
	/** Main's queued or steering inputs, a send held behind a close among them (32.25). */
	readonly inputsQueued: boolean;
	/** Limit Recovery: an open cut-off or a scheduled continuation. */
	readonly limitRecovery: boolean;
	/** A head move started and not moved (ADR-0014). */
	readonly headMoving: boolean;
}

export type SessionCommandRequest =
	| { readonly kind: "head_move" | "fork" }
	/** `policy`: the limit policy's own continuation of the current cut-off. */
	| {
			readonly kind: "provider_switch";
			readonly policy: boolean;
			/** The target runs on another driver, which starts from a handoff (ad4c). */
			readonly crossDriver?: boolean;
	  };

/** The one admission for the commands the ledger does not own; undefined admits. */
export const admitSessionCommand = (
	request: SessionCommandRequest,
	facts: SessionCommandFacts,
): SessionRefusal | undefined => {
	if (facts.headMoving) return "head_move_in_progress";
	switch (request.kind) {
		// A fork reads a settled boundary (or a Side Thread's cut), so a Run never refuses it (t3code).
		case "fork":
			return undefined;
		// A switch starts its continuation turn on the next account, so only a Run refuses it.
		case "provider_switch":
			if (request.policy) return undefined;
			if (facts.runActive) return "run_active";
			// ad4c: another driver could not answer an open prompt or take the
			// queued inputs the old one holds, so a user's cross-driver switch waits.
			if (request.crossDriver && facts.interactionPending)
				return "interaction_pending";
			return request.crossDriver && facts.inputsQueued
				? "inputs_queued"
				: undefined;
		case "head_move":
			if (facts.runActive) return "run_active";
			if (facts.interactionPending) return "interaction_pending";
			if (facts.inputsQueued) return "inputs_queued";
			return facts.limitRecovery ? "limit_recovery" : undefined;
	}
};

/** A head move started with no moved (ADR-0014): the inbox's admit and the admission both read it. */
export const headMoveInProgress = (
	sql: SqlClient.SqlClient,
	sessionId: string,
) =>
	sql`EXISTS (SELECT 1 FROM events started
		WHERE started.session_id = ${sessionId} AND started.type = 'head.move_started'
		AND NOT EXISTS (SELECT 1 FROM events moved
			WHERE moved.session_id = started.session_id AND moved.type = 'head.moved'
			AND json_extract(moved.data, '$.moveId') = json_extract(started.data, '$.moveId')))`;

export const readSessionCommandFacts = (sessionId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const view = yield* loadLedgerView(sessionId);
		const [row] = yield* sql<{
			inputs_queued: number;
			prompt_open: number;
			limited: number | null;
			head_moving: number;
		}>`SELECT
			EXISTS (SELECT 1 FROM pending_inputs WHERE session_id = ${sessionId}
				AND state IN ('queued', 'steering')) AS inputs_queued,
			EXISTS (SELECT 1 FROM pending_approvals WHERE session_id = ${sessionId}
				AND status = 'pending') AS prompt_open,
			(SELECT json_extract(limit_recovery, '$.cutOffMessageId') IS NOT NULL
				OR json_extract(limit_recovery, '$.scheduledAt') IS NOT NULL
				FROM sessions WHERE id = ${sessionId}) AS limited,
			${headMoveInProgress(sql, sessionId)} AS head_moving`;
		return {
			runActive: view?.active !== undefined,
			interactionPending:
				row?.prompt_open === 1 ||
				(view?.interactions.some(
					(interaction) => interaction.tag === "Pending",
				) ??
					false),
			inputsQueued: row?.inputs_queued === 1,
			limitRecovery: row?.limited === 1,
			headMoving: row?.head_moving === 1,
		} satisfies SessionCommandFacts;
	});

/** Reads the facts and fails with the typed refusal the UI shows. */
export const admitOrRefuse = (
	sessionId: string,
	request: SessionCommandRequest,
) =>
	Effect.gen(function* () {
		const reason = admitSessionCommand(
			request,
			yield* readSessionCommandFacts(sessionId),
		);
		if (reason !== undefined)
			return yield* new SessionBusy({
				sessionId,
				command: request.kind,
				reason,
			});
	});

type HeadMoveStart = EventPayloadMap["head.move_started"];

/** Journals a head move's start (ADR-0014); finishHeadMove lands it. */
export const startHeadMove = (
	sessionId: string,
	provider: string,
	move: Omit<HeadMoveStart, "moveId"> & { readonly moveId?: string },
) =>
	Effect.gen(function* () {
		const started: HeadMoveStart = {
			...move,
			moveId: move.moveId ?? randomUUID(),
		};
		yield* (yield* ClaudeEventPersistEffectTag).persistEvent(
			canonicalEvent("head.move_started", sessionId, started, { provider }),
		);
		return started;
	});

/**
 * Lands a started move on the row as it is now, and journals it moved in the same commit. The
 * startup roll-forward reuses it, so a move whose daemon died between the two still lands.
 */
export const finishHeadMove = (sessionId: string, move: HeadMoveStart) =>
	Effect.gen(function* () {
		const row = yield* (yield* ReadQueryEffectTag).getSession(sessionId);
		if (!row) return;
		const sql = yield* SqlClient.SqlClient;
		const [done] = yield* sql<{ n: number }>`SELECT 1 AS n FROM events
			WHERE session_id = ${sessionId} AND type = 'head.moved'
			AND json_extract(data, '$.moveId') = ${move.moveId} LIMIT 1`;
		if (done) return;
		// 82tn.51: the move names its target, and its moved alone moves the Head. A move journaled
		// before targets existed has none, so it lands where the Head already is.
		yield* (yield* ClaudeEventPersistEffectTag).persistEvent(
			canonicalEvent(
				"head.moved",
				sessionId,
				"to" in move
					? { moveId: move.moveId, to: move.to ?? null }
					: { moveId: move.moveId },
				{ provider: row.provider },
			),
		);
	});

/** The resend a move admits after it lands: one input, whoever admits it (82tn.51). */
export const resendInputId = (moveId: string) => `resend:${moveId}`;

/**
 * The project's moves a daemon died inside (ADR-0014): started and never moved, or a session's
 * newest move landed with its resend not yet admitted (82tn.51).
 */
export const danglingHeadMoves = (projectId: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const rows = yield* sql<{ session_id: string; data: string }>`
			SELECT started.session_id, started.data FROM events started
			JOIN sessions ON sessions.id = started.session_id
			WHERE started.type = 'head.move_started' AND sessions.project_id = ${projectId}
			AND (NOT EXISTS (SELECT 1 FROM events moved
					WHERE moved.session_id = started.session_id AND moved.type = 'head.moved'
					AND json_extract(moved.data, '$.moveId') = json_extract(started.data, '$.moveId'))
				OR (json_type(started.data, '$.resend') IS NOT NULL
					AND started.sequence = (SELECT MAX(sequence) FROM events
						WHERE session_id = started.session_id AND type = 'head.move_started')
					AND NOT EXISTS (SELECT 1 FROM pending_inputs
						WHERE input_id = 'resend:' || json_extract(started.data, '$.moveId'))
					AND NOT EXISTS (SELECT 1 FROM messages
						WHERE input_id = 'resend:' || json_extract(started.data, '$.moveId'))))
			ORDER BY started.sequence`;
		return rows.map((row) => ({
			sessionId: row.session_id,
			move: JSON.parse(row.data) as HeadMoveStart,
		}));
	});

/**
 * A session mutation, typed as the canonical event it becomes. Indexing
 * `EventPayloadMap` is what makes the parity gap unrepresentable: a mutation
 * with no `session.*` event cannot be expressed as a command, and the read
 * model is projected from those events, so it cannot drift from them either.
 */
type SessionCommandType =
	| "session.created"
	| "session.renamed"
	| "session.workspace_changed"
	| "session.setup_started"
	| "session.setup_output"
	| "session.setup_finished"
	| "session.settled"
	| "session.unsettled"
	| "session.archived"
	| "session.unarchived"
	| "session.pinned"
	| "session.unpinned"
	| "session.snoozed"
	| "session.auto_settle_set"
	| "session.jev_set"
	| "session.diff_base_set"
	| "folder_timeline.evicted"
	| "session.unsnoozed"
	| "session.deleted"
	| "session.provider_changed"
	| "session.forked";

export type SessionCommand = {
	[K in SessionCommandType]: {
		readonly type: K;
		readonly data: K extends "session.created"
			? Omit<EventPayloadMap[K], keyof SessionPlacement> & SessionPlacement
			: EventPayloadMap[K];
	};
}[SessionCommandType];

/** Called inside the creator's write transaction, before any seed or append. */
const requireLiveCreationRefs = (data: EventPayloadMap["session.created"]) =>
	Effect.gen(function* () {
		for (const id of [data.sessionId, ...sessionCreatedLineage(data)]) {
			if (yield* isSessionDeleted(id))
				return yield* new SessionCommandError({
					operation: "session.created.deleted",
					cause: `Session ${id} has been deleted`,
				});
		}
	});

/**
 * Upstream sync varies for a real reason: OpenCode keeps its own session
 * registry that has to be told about mutations, Cursor stores local agents,
 * and the Claude Agent SDK has no such registry.
 *
 * Sync is best-effort by contract — the local write is authoritative, so a
 * failure here is logged, never propagated.
 */
export interface SessionUpstreamAdapter {
	readonly provider: KnownProviderDriverKind;
	readonly sync: (
		command: SessionCommand,
	) => Effect.Effect<void, Cause.UnknownError>;
}

export type ApplySessionCommandOptions = {
	/** A new session's pick, or a cross-driver switch's target pick (ad4c). */
	readonly pick?: TurnSettings;
	readonly source?: AutoTitleSource;
	/**
	 * The directory a created session was made in. Its workspace is recorded in
	 * a later commit, and readers between the two resolve this, not the root.
	 */
	readonly nativeDirectory?: string;
	/** A standalone commit may decline before append, under its write permit and transaction. */
	readonly beforeWrite?: Effect.Effect<boolean, SqlError>;
	/**
	 * Override the provider adapter while retaining the canonical
	 * append/project/sync pipeline. SessionManager uses this to fold its richer
	 * end-session and named-instance cleanup into the command seam.
	 */
	readonly upstreamAdapter?: SessionUpstreamAdapter | null;
} & ( // A joined commit's caller owns publication; Draft changes require this seam's commit.
	| { readonly project: CommitAndSignalProject; readonly draftChange?: never }
	| { readonly project?: undefined; readonly draftChange?: DraftChange }
);

export const openCodeUpstreamAdapter = (
	api: OpenCodeAPI,
): SessionUpstreamAdapter => ({
	provider: "opencode",
	sync: (command) => {
		switch (command.type) {
			case "session.deleted":
				// No retry: delete is not idempotent, and upstream cleanup is
				// best-effort.
				return Effect.tryPromise(() =>
					api.session.delete(command.data.sessionId),
				).pipe(Effect.asVoid);
			case "session.renamed":
				return Effect.tryPromise(() =>
					api.session.update(command.data.sessionId, {
						title: command.data.title,
					}),
				).pipe(Effect.asVoid);
			case "session.created":
				// Whoever created the session chose its id — upstream for
				// OpenCode-backed sessions, locally for the rest — so by the time this
				// event exists upstream already has it. Nothing to replicate.
				return Effect.void;
			case "session.settled":
			case "session.unsettled":
			case "session.archived":
			case "session.unarchived":
			case "session.pinned":
			case "session.unpinned":
			case "session.snoozed":
			case "session.auto_settle_set":
			case "session.jev_set":
			case "session.diff_base_set":
			case "folder_timeline.evicted":
			case "session.unsnoozed":
			case "session.provider_changed":
			case "session.workspace_changed":
			case "session.setup_started":
			case "session.setup_output":
			case "session.setup_finished":
				// Triage state belongs to Conduit and has no provider-side equivalent.
				return Effect.void;
			case "session.forked":
				// Same: the fork happened upstream first, which is where the forked
				// session's id came from. This event records its lineage locally.
				return Effect.void;
		}
	},
});

export const claudeUpstreamAdapter: SessionUpstreamAdapter = {
	provider: "claude",
	// The Claude Agent SDK has no server-side session registry to keep in step.
	sync: () => Effect.void,
};

export const sessionUpstreamAdapter = (
	provider: KnownProviderDriverKind,
	/** Absent for daemon-originated commands; upstream sync is best-effort (ADR-0004). */
	api: OpenCodeAPI | undefined,
): Effect.Effect<SessionUpstreamAdapter> =>
	Effect.gen(function* () {
		switch (provider) {
			case "opencode":
				return api
					? openCodeUpstreamAdapter(api)
					: {
							provider,
							sync: (command) =>
								Effect.logWarning(
									"No OpenCode client to sync this session change upstream",
									command.type,
								),
						};
			case "claude":
				return claudeUpstreamAdapter;
			case "cursor":
			case "codex": {
				const config = yield* Effect.serviceOption(ConfigTag);
				const adapters = yield* Effect.serviceOption(ProviderAdapters);
				const adapter =
					provider === "codex" ? codexUpstreamAdapter : cursorUpstreamAdapter;
				return adapter(
					config._tag === "Some" &&
						config.value.configDir !== undefined &&
						adapters._tag === "Some"
						? {
								workspaceRoot: config.value.projectDir,
								configDir: config.value.configDir,
								processTable: adapters.value.processTable,
							}
						: undefined,
				);
			}
			default:
				return assertNever(provider);
		}
	});

/**
 * Apply a session mutation: append, project, sync.
 *
 * The local write is authoritative and strict — if the projection fails, so
 * does this effect, because a user told the session was deleted must not find
 * it still listed. Upstream sync is best-effort and cannot fail the command.
 *
 */
export const applySessionCommand = (
	command: SessionCommand,
	options: ApplySessionCommandOptions = {},
) =>
	Effect.gen(function* () {
		const log = yield* LoggerTag;
		const readQuery = yield* ReadQueryEffectTag;
		const eventStore = yield* EventStoreEffectTag;
		const projectionRunner = yield* ProjectionRunnerEffectTag;
		const sql = yield* SqlClient.SqlClient;

		const { sessionId } = command.data;

		const commitAndSignal = yield* makeCommitAndSignal.pipe(
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(EventStoreEffectTag, eventStore),
			Effect.provideService(ProjectionRunnerEffectTag, projectionRunner),
		);

		const row = yield* readQuery.getSession(sessionId).pipe(
			Effect.mapError(
				(cause) =>
					new SessionCommandError({
						operation: `${command.type}.getSession`,
						cause,
					}),
			),
		);

		// session.created is the one command that does not require an existing
		// row — it is what brings the row into being, and its payload names the
		// provider. Every other command describes a change to a row that must
		// already be there: no row is not an error (it may already be gone, and
		// upstream may still hold it), there is simply nothing to record.
		// This is why forkOpenCodeSession applies session.created before any
		// session.forked can land: an UPDATE onto a row that is not there yet
		// writes nothing and reports success.
		const appendProvider =
			command.type === "session.created"
				? command.data.provider
				: row?.provider;
		if (appendProvider === undefined && options.beforeWrite !== undefined)
			return;

		if (appendProvider !== undefined) {
			let applied = true;
			const append = Effect.gen(function* () {
				if (command.type === "session.created")
					yield* requireLiveCreationRefs(command.data);
				// Read under the write permit, after beforeWrite, before deletion can
				// cascade or retention can reclaim the canonical launch evidence.
				const worktreeOwnership =
					command.type === "session.deleted"
						? yield* readSessionWorktreeOwnershipSnapshot(
								eventStore.projectId,
								sessionId,
							)
						: undefined;
				const metadata = {
					provider: appendProvider,
					createdAt: Date.now(),
					metadata: {
						source: options.source ?? "relay",
						...(options.nativeDirectory === undefined
							? {}
							: { nativeDirectory: options.nativeDirectory }),
					},
				};
				const events = [
					command.type === "session.deleted"
						? canonicalEvent(
								"session.deleted",
								sessionId,
								{
									sessionId,
									...(command.data.childSessionIds
										? { childSessionIds: command.data.childSessionIds }
										: {}),
									...(worktreeOwnership ? { worktreeOwnership } : {}),
								},
								metadata,
							)
						: canonicalEvent(command.type, sessionId, command.data, metadata),
					...((command.type === "session.created" ||
						command.type === "session.provider_changed") &&
					options.pick
						? sessionPickEvents(sessionId, options.pick)
						: []),
				];
				return yield* eventStore.appendBatch(events);
			});
			const write = (project: CommitAndSignalProject) =>
				Effect.gen(function* () {
					yield* project(yield* append);
					yield* (options.draftChange?.write ?? Effect.void).pipe(
						Effect.provideService(SqlClient.SqlClient, sql),
					);
				});
			yield* Effect.gen(function* () {
				yield* (
					options.beforeWrite !== undefined
						? commitAndSignal.write((project) =>
								Effect.gen(function* () {
									applied = yield* options.beforeWrite ?? Effect.succeed(true);
									if (applied) yield* write(project);
								}),
							)
						: options.project
							? Effect.flatMap(append, options.project)
							: commitAndSignal.write(write)
				).pipe(
					Effect.mapError(
						(cause) =>
							new SessionCommandError({
								operation: `${command.type}.commit`,
								cause,
							}),
					),
				);
				if (applied) yield* options.draftChange?.publish ?? Effect.void;
			}).pipe(Effect.uninterruptible);
			if (!applied) return;
		}

		// ADR-0004: the local write is authoritative. A rejected rename must
		// not reach upstream and echo back over the winning local title.
		if (
			appendProvider !== undefined &&
			command.type === "session.renamed" &&
			options.project === undefined
		) {
			const projected = yield* readQuery.getSession(sessionId).pipe(
				Effect.mapError(
					(cause) =>
						new SessionCommandError({
							operation: `${command.type}.getSession`,
							cause,
						}),
				),
			);
			if (projected?.title !== command.data.title) {
				log.debug("Skipping upstream sync for unapplied session rename", {
					sessionId,
				});
				return;
			}
		}

		yield* Effect.gen(function* () {
			const account =
				options.upstreamAdapter === undefined &&
				(command.type === "session.renamed" ||
					command.type === "session.deleted")
					? yield* (yield* AccountDirectory).resolve(
							row === undefined
								? { _tag: "DriverDefault", driver: "opencode" }
								: { _tag: "Id", id: row.provider },
						)
					: undefined;
			const adapter =
				options.upstreamAdapter !== undefined
					? options.upstreamAdapter
					: command.type === "session.renamed" ||
							command.type === "session.deleted"
						? yield* sessionUpstreamAdapter(
								account?.driver ?? "opencode",
								undefined,
							)
						: null;

			if (adapter !== null) {
				const instances = yield* Effect.serviceOption(OpenCodeInstancesTag);
				const config = yield* Effect.serviceOption(ConfigTag);
				// WorkspaceLive calls this command seam, so resolving through it here
				// would create a service cycle. The captured row also survives deletion.
				const directory =
					config._tag === "Some"
						? storedWorkingDirectory(config.value.projectDir, row?.workspace)
						: undefined;
				const sync =
					options.upstreamAdapter === undefined &&
					(command.type === "session.renamed" ||
						command.type === "session.deleted") &&
					account !== undefined &&
					PROVIDER_DRIVERS[account.driver].runsOpenCodeServer &&
					instances._tag === "Some"
						? Effect.scoped(
								Effect.flatMap(
									instances.value.use(account.id, directory ?? null),
									(client) => openCodeUpstreamAdapter(client).sync(command),
								),
							)
						: adapter.sync(command);
				yield* sync;
			}
		}).pipe(
			Effect.catch((cause) =>
				Effect.sync(() => {
					log.warn("Upstream session sync failed", {
						operation: command.type,
						sessionId,
						cause,
					});
				}),
			),
		);
	}).pipe(
		Effect.annotateLogs("sessionId", command.data.sessionId),
		Effect.withSpan("session.applySessionCommand", {
			attributes: { sessionId: command.data.sessionId, type: command.type },
		}),
	);

export const normalizeSessionTitle = (title?: string): string => {
	const trimmed = title?.trim();
	return trimmed ? trimmed : UNTITLED_SESSION_TITLE;
};

/**
 * Create a session on an OpenCode server and record it locally.
 *
 * The one mutation that cannot be expressed as a command on its own: OpenCode
 * names the native session, a session Conduit already named (draft, worktree
 * launch) keeps its id and binds OpenCode's (82tn.80), and a command needs the
 * id before it can be built.
 * So the direct `api.session.create` call lives here, next to the sync adapter,
 * and applying `session.created` is folded into the same function rather than
 * left to the caller.
 *
 * That folding is the point. A caller who creates the session upstream and
 * forgets to record it locally can make the session absent from the read model; there is no
 * longer a way to express it from outside this module.
 */
export const createOpenCodeSession = (
	title: string | undefined,
	provider: string,
	pick?: TurnSettings,
	reservedSessionId?: string,
	permissionMode?: SessionPermissionMode,
	directory?: string,
	draftChange?: (sessionId: string) => DraftChange,
) =>
	Effect.gen(function* () {
		const api = yield* OpenCodeAPITag;
		const settings =
			pick ?? (yield* loadServerSessionPick("opencode", provider));

		const ids = yield* Effect.serviceOption(OpenCodeSessionIds);
		const create = Effect.gen(function* () {
			// No retry: create is not idempotent — retrying could produce duplicates.
			// OpenCode names the native session; a session Conduit already named
			// keeps its id and binds OpenCode's (82tn.80), otherwise it adopts it.
			const native = yield* Effect.tryPromise(() =>
				// "Untitled" keeps OpenCode's own titler off sessions Conduit titles.
				api.session.create({
					title: normalizeSessionTitle(title),
					...(directory === undefined ? {} : { directory }),
				}),
			).pipe(
				Effect.mapError(
					(cause) =>
						new SessionCommandError({
							operation: "session.created.upstream",
							cause,
						}),
				),
			);

			const session = { ...native, id: reservedSessionId ?? native.id };
			yield* applySessionCommand(
				{
					type: "session.created",
					data: {
						sessionId: session.id,
						title: normalizeSessionTitle(session.title),
						provider,
						driver: "opencode",
						providerSessionId: native.id,
						...(permissionMode === undefined ? {} : { permissionMode }),
					},
				},
				{
					pick: settings,
					...(directory === undefined ? {} : { nativeDirectory: directory }),
					...(draftChange ? { draftChange: draftChange(session.id) } : {}),
				},
			);

			return session;
		});
		const bound = ids._tag === "Some" ? ids.value.binding(create) : create;
		const creationGate = yield* Effect.serviceOption(
			OpenCodeSessionCreationGateTag,
		);
		return yield* creationGate._tag === "Some"
			? creationGate.value.withPermits(1)(bound)
			: bound;
	}).pipe(
		Effect.annotateLogs("operation", "createOpenCodeSession"),
		Effect.withSpan("session.createOpenCodeSession"),
	);

/**
 * Fork a session on an OpenCode server and record the forked session locally.
 *
 * Creation's asymmetry again: OpenCode chooses the forked session's id, so the
 * direct `api.session.fork` call lives here and `session.created` is applied in
 * the same function. Before this, the forked session reached the read model
 * only if the provider event stream happened to mention it — with no parent, so
 * it surfaced as a root session in the sidebar.
 *
 * The fork keeps the parent's messages up to and including `messageId`, or all
 * of them when it is omitted. Resolve the boundary id before publishing creation;
 * its timestamp follows the fork's stored copy when that row is projected.
 */
/** A test holds an OpenCode fork at `step`, so it can stop the daemon there (82tn.81). */
const forkPause = (step: "forked" | "bound") =>
	Effect.suspend(() =>
		process.env["NODE_ENV"] === "test" &&
		process.env["CONDUIT_TEST_OPENCODE_FORK_PAUSE_AT"] === step
			? Effect.never
			: Effect.void,
	);

export const forkOpenCodeSession = (
	parentSessionId: string,
	account: Account,
	messageId?: string,
	side?: { title: string; inputId: string },
	/** The fork's id, named by a caller that made its worktree first (82tn.54); otherwise OpenCode's. */
	sessionId?: string,
) =>
	Effect.gen(function* () {
		const api = yield* OpenCodeAPITag;
		const readQueryOption = yield* Effect.serviceOption(ReadQueryEffectTag);
		const parent =
			readQueryOption._tag === "Some"
				? yield* readQueryOption.value.getSession(parentSessionId)
				: undefined;
		if (!parent) return yield* new PickRequired();
		const pick = yield* loadServerSessionPick("opencode", account.id, parent);
		// An explicit fork must not succeed upstream before its ordering key is
		// known. Otherwise a provider read failure creates a new legacy fallback.
		const parentHistory =
			messageId === undefined
				? undefined
				: yield* Effect.tryPromise(() =>
						api.session.messages(parentSessionId),
					).pipe(
						Effect.mapError(
							(cause) =>
								new SessionCommandError({
									operation: "session.forked.boundary",
									cause,
								}),
						),
					);
		const boundaryIndex =
			parentHistory?.findIndex((message) => message.id === messageId) ?? -1;
		const requestedBoundary = parentHistory?.[boundaryIndex];
		if (
			messageId !== undefined &&
			requestedBoundary?.time?.created === undefined
		) {
			return yield* new SessionCommandError({
				operation: "session.forked.boundary",
				cause: "OpenCode fork boundary is missing or has no creation timestamp",
			});
		}
		// The given message is kept, as Claude forks keep theirs. OpenCode copies
		// the messages before its messageID, so name the one after the boundary.
		const cutBefore = parentHistory?.[boundaryIndex + 1]?.id;

		const ids = yield* Effect.serviceOption(OpenCodeSessionIds);
		const commitAndSignal = yield* makeCommitAndSignal;
		const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
		const overrides = yield* Effect.serviceOption(OverridesStateTag);
		// OpenCode names the fork and re-ids every copy it makes (82tn.81). The fork and its
		// binding are one step inside the id map's gate, so the copies' events wait for the
		// binding instead of adopting the fork, and a crash between them leaves no session.
		const forkAndBind = Effect.gen(function* () {
			// No retry: fork is not idempotent — retrying could produce duplicates.
			const native = yield* Effect.tryPromise(() =>
				api.session.fork(parentSessionId, {
					...(cutBefore !== undefined && { messageID: cutBefore }),
				}),
			).pipe(
				Effect.mapError(
					(cause) =>
						new SessionCommandError({
							operation: "session.forked.upstream",
							cause,
						}),
				),
			);
			yield* forkPause("forked");
			// Until the binding lands, the fork is addressed by its native id.
			const session = { ...native, id: sessionId ?? native.id };
			const title = side
				? sideThreadTitle(side.title)
				: normalizeSessionTitle(native.title);
			if (side) {
				// OpenCode's later session.updated events must carry the same title.
				// The Ask rules land before session.created is applied.
				yield* Effect.tryPromise(() =>
					api.session.update(native.id, {
						title,
						permission: sideThreadPermissionRules("ask"),
					}),
				).pipe(
					Effect.mapError(
						(cause) =>
							new SessionCommandError({
								operation: "session.forked.title",
								cause,
								message: "Could not set the Side Thread title",
							}),
					),
				);
			}

			// A fork inherits its parent's provider. Forking is an OpenCode
			// operation, so an unreadable parent can only mean the read model is not
			// wired here at all — in which case nothing is projected anyway.
			// The fork's newest message is its copy of the boundary. Its id, not the
			// parent's, orders the fork's own transcript at that boundary.
			const forkTip = yield* Effect.tryPromise(() =>
				api.session.messagesPage(native.id, { limit: 1 }),
			).pipe(
				Effect.map((messages) => messages.at(-1)),
				Effect.catch((error) =>
					Effect.logWarning(
						`Could not determine fork point for ${native.id}: ${String(error)}`,
					).pipe(Effect.as(undefined)),
				),
			);
			let forkPointEvent = forkTip?.id ?? messageId;
			if (forkPointEvent === undefined && readQueryOption._tag === "Some") {
				const parentMessages =
					yield* readQueryOption.value.getSessionMessagesWithParts(
						parentSessionId,
					);
				// A lagging projection cannot replace a known provider boundary.
				forkPointEvent = parentMessages.at(-1)?.id;
			}

			const publish = commitAndSignal.write((project) =>
				Effect.gen(function* () {
					yield* applySessionCommand(
						{
							type: "session.created",
							data: {
								sessionId: session.id,
								title,
								provider: account.id,
								driver: "opencode",
								...forkPlacement(parentSessionId, Boolean(side)),
								...(side
									? {
											permissionMode: "ask" as const,
											startInputId: side.inputId,
										}
									: {}),
								...(forkPointEvent === undefined ? {} : { forkPointEvent }),
								...(forkTip?.time?.created === undefined
									? {}
									: { forkPointTimestamp: forkTip.time.created }),
								inheritsHistory: false,
								providerSessionId: native.id,
							},
						},
						{ pick, project },
					);
					if (workspace._tag === "Some")
						yield* workspace.value.inherit(session.id, parentSessionId, {
							project,
						});
					if (side && overrides._tag === "Some")
						yield* setPermissionMode(session.id, "ask").pipe(
							Effect.provideService(OverridesStateTag, overrides.value),
						);
				}),
			);
			yield* workspace._tag === "Some"
				? workspace.value.withLaunch(session.id, publish)
				: publish;
			return { ...session, ...(side ? { title } : {}), forkPointEvent };
		});
		// Interrupting between the fork and its binding would release the gate with the fork unbound.
		const { forkPointEvent, ...session } = yield* Effect.uninterruptible(
			ids._tag === "Some" ? ids.value.binding(forkAndBind) : forkAndBind,
		);
		yield* forkPause("bound");
		const forkPointTimestamp =
			readQueryOption._tag === "Some"
				? (yield* readQueryOption.value.getSession(session.id))
						?.fork_point_timestamp
				: undefined;

		return {
			...session,
			forkMessageId: forkPointEvent,
			...(forkPointTimestamp == null ? {} : { forkPointTimestamp }),
		};
	}).pipe(
		Effect.annotateLogs("operation", "forkOpenCodeSession"),
		Effect.withSpan("session.forkOpenCodeSession"),
	);

const forkRefusalError = (parentId: string, refusal: ForkRefusal) => {
	if (refusal.reason === "no_completed_turn")
		return new SessionCommandError({
			operation: "session.side_thread.no_completed_turn",
			cause: parentId,
			message: "Wait for this session's first reply to finish.",
		});
	if (refusal.reason === "point_not_found") {
		const message = `Fork point ${refusal.messageId} was not found in the session history`;
		return new SessionCommandError({
			operation: "session.forked.point",
			cause: message,
			message,
		});
	}
	return new SessionCommandError({
		operation: "session.forked.claude",
		cause: "Claude fork boundary has no persisted message ordering key",
		message:
			refusal.reason === "no_transcript"
				? "This session has no messages yet. Send a message first."
				: `Fork point ${refusal.messageId} was not found in the session history`,
	});
};

/** Resolve the fork's destination before contacting a runtime. */
const forkSessionInWorkspace = (
	parentSessionId: string,
	options?: {
		messageId?: string;
		instanceId?: string;
		side?: { title: string; inputId: string };
		/** The services are another project's: the fork starts fresh in its folder. */
		intoProject?: boolean;
		/** The fork's id, chosen by a caller that made its worktree first (82tn.54). */
		sessionId?: string;
	},
) =>
	Effect.gen(function* () {
		const readOption = yield* Effect.serviceOption(ReadQueryEffectTag);
		const config = yield* Effect.serviceOption(ConfigTag);
		const parent =
			readOption._tag === "Some"
				? yield* readOption.value.getSession(parentSessionId)
				: undefined;
		const accounts = yield* AccountDirectory;
		const sourceAccount = yield* accounts.resolve(
			parent === undefined
				? { _tag: "DriverDefault", driver: "opencode" }
				: { _tag: "Id", id: parent.provider },
		);
		const account = options?.instanceId
			? yield* accounts.resolve({ _tag: "Id", id: options.instanceId })
			: sourceAccount;
		const sameDriver = account.driver === sourceAccount.driver;
		const involvesCodex =
			account.driver === "codex" || sourceAccount.driver === "codex";
		if (
			!sameDriver &&
			(!involvesCodex || PROVIDER_DRIVERS[account.driver].runsOpenCodeServer)
		)
			return yield* new SessionCommandError({
				operation: "session.forked.unsupported_account",
				cause: `${sourceAccount.driver} to ${account.driver}`,
				message:
					"Cross-provider forks require Codex and a transcript destination",
			});
		if (
			options?.intoProject &&
			config._tag === "Some" &&
			!existsSync(config.value.projectDir)
		)
			return yield* new SessionCommandError({
				operation: "session.forked.project",
				cause: config.value.projectDir,
				message: `The target project's folder ${config.value.projectDir} is missing`,
			});
		if (options?.side) {
			if (!parent) {
				return yield* new SessionCommandError({
					operation: "session.side_thread.parent_not_found",
					cause: parentSessionId,
					message: `Parent session ${parentSessionId} was not found`,
				});
			}
			if (parent.side_thread === 1) {
				return yield* new SessionCommandError({
					operation: "session.side_thread.nested",
					cause: parentSessionId,
					message: "Cannot start a Side Thread from a Side Thread",
				});
			}
		}
		const eventStore = yield* Effect.serviceOption(EventStoreEffectTag);
		if (
			PROVIDER_DRIVERS[account.driver].runsOpenCodeServer &&
			!options?.intoProject
		) {
			// A native OpenCode fork needs only the Side Thread's mid-turn cut.
			const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
			const messageId =
				options?.messageId ??
				(options?.side && eventStore._tag === "Some" && sql._tag === "Some"
					? yield* readSideThreadForkBoundary(parentSessionId).pipe(
							Effect.catchTag("ForkRefusal", (refusal) =>
								Effect.fail(forkRefusalError(parentSessionId, refusal)),
							),
							Effect.provideService(SqlClient.SqlClient, sql.value),
						)
					: undefined);
			const instances = yield* OpenCodeInstancesTag;
			const directory = yield* (yield* SessionWorkspaceTag).get(
				parentSessionId,
			);
			const api = yield* instances.use(account.id, directory).pipe(
				Effect.mapError(
					(cause) =>
						new SessionCommandError({
							operation: "session.forked.opencode",
							cause,
						}),
				),
			);
			const fork = forkOpenCodeSession(
				parentSessionId,
				account,
				messageId,
				options?.side,
				options?.sessionId,
			).pipe(Effect.provideService(OpenCodeAPITag, api));
			const creationGate = yield* Effect.serviceOption(
				OpenCodeSessionCreationGateTag,
			);
			const initializedFork = options?.side
				? Effect.uninterruptible(fork)
				: fork;
			const forked = yield* creationGate._tag === "Some"
				? creationGate.value.withPermits(1)(initializedFork)
				: initializedFork;
			return {
				...forked,
				provider: "opencode" as const,
			};
		}
		const digestFork =
			PROVIDER_DRIVERS[account.driver].forkStrategy === "transcript-digest";
		if (!parent)
			return yield* new SessionCommandError({
				operation: "session.forked.parent_not_found",
				cause: parentSessionId,
				message: `Parent session ${parentSessionId} was not found`,
			});
		const projections = yield* Effect.serviceOption(ProjectionRunnerEffectTag);
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		if (
			readOption._tag === "None" ||
			eventStore._tag === "None" ||
			projections._tag === "None" ||
			sql._tag === "None"
		) {
			return yield* new SessionCommandError({
				operation: digestFork
					? "session.forked.transcript"
					: "session.forked.claude",
				cause: digestFork
					? "Transcript fork requires a persisted parent session"
					: "Claude fork requires provider state persistence",
			});
		}
		const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
		const native = yield* Effect.gen(function* () {
			if (digestFork) return undefined;
			switch (account.driver) {
				case "claude": {
					const state = yield* Effect.serviceOption(ProviderStateEffectTag);
					if (state._tag === "None")
						return yield* new SessionCommandError({
							operation: "session.forked.claude",
							cause: "Claude fork requires provider state persistence",
						});
					if (config._tag === "None" || config.value.claudeSdk === undefined)
						return yield* new SessionCommandError({
							operation: "session.forked.claude",
							cause: "Claude fork requires project SDK configuration",
						});
					return {
						account,
						config: config.value,
						sdk: config.value.claudeSdk,
						state: state.value,
					};
				}
				case "opencode":
					// Only a fork into another project gets here; it starts a fresh
					// session on that folder's server, seeded after publication.
					return undefined;
				case "cursor":
					return yield* new SessionCommandError({
						operation: "session.forked.unsupported_account",
						cause: account.driver,
					});
				case "codex":
					// Like Claude, defer native launch until the inherited cut is durable.
					return undefined;
				default:
					return assertNever(account);
			}
		});
		const commitAndSignal = yield* makeCommitAndSignal.pipe(
			Effect.provideService(EventStoreEffectTag, eventStore.value),
			Effect.provideService(ProjectionRunnerEffectTag, projections.value),
			Effect.provideService(SqlClient.SqlClient, sql.value),
		);
		const source = yield* readForkSource(parentSessionId, {
			...(options?.messageId !== undefined && { messageId: options.messageId }),
			// Like a Side Thread, a fork into another project cuts at the last
			// settled turn, so a Run in progress is not seeded half-written.
			sideThread: options?.side !== undefined || options?.intoProject === true,
		}).pipe(
			Effect.catchTag("ForkRefusal", (refusal) =>
				Effect.fail(forkRefusalError(parentSessionId, refusal)),
			),
			Effect.provideService(SqlClient.SqlClient, sql.value),
		);
		const side = options?.side;
		const title = side ? sideThreadTitle(side.title) : `${parent.title} (fork)`;
		const projectConfig = config;
		const openCode =
			account.driver === "opencode"
				? yield* Effect.gen(function* () {
						if (projectConfig._tag === "None")
							return yield* new SessionCommandError({
								operation: "session.forked.opencode",
								cause: "OpenCode fork requires the target project's folder",
							});
						const directory = projectConfig.value.projectDir;
						const api = yield* (yield* OpenCodeInstancesTag)
							.use(account.id, directory)
							.pipe(
								Effect.mapError(
									(cause) =>
										new SessionCommandError({
											operation: "session.forked.opencode",
											cause,
										}),
								),
							);
						return { api, directory };
					})
				: undefined;
		const fork = yield* Effect.gen(function* () {
			if (!native) {
				// OpenCode names the seeded fork's native session; the fork binds it (82tn.80).
				const id =
					options?.sessionId ??
					(openCode ? `ses_${randomUUID().replaceAll("-", "")}` : randomUUID());
				const configDir =
					projectConfig._tag === "Some"
						? (projectConfig.value.configDir ?? DEFAULT_CONFIG_DIR)
						: DEFAULT_CONFIG_DIR;
				// A fork into another project starts a fresh thread in that project's
				// folder; the runner seeds it with the fork digest on its first turn.
				const codex =
					account.driver === "codex" &&
					sourceAccount.driver === "codex" &&
					!options?.intoProject
						? yield* Effect.gen(function* () {
								const { home } = yield* prepareCodexAccount(account, configDir);
								const forkSource = yield* resolveCodexForkSource(
									parentSessionId,
									source.boundary.messageId,
									home,
									configDir,
								).pipe(Effect.provideService(SqlClient.SqlClient, sql.value));
								const cwd =
									workspace._tag === "Some"
										? yield* workspace.value.get(parentSessionId)
										: projectConfig._tag === "Some"
											? projectConfig.value.projectDir
											: process.cwd();
								return forkSource ? { home, forkSource, cwd } : undefined;
							}).pipe(
								Effect.mapError(
									(cause) =>
										new SessionCommandError({
											operation: "session.forked.codex",
											cause,
										}),
								),
							)
						: undefined;
				const pick = yield* sameDriver
					? Effect.fromResult(
							resolveServerSessionPick(
								account.driver,
								storedSessionPick(parent, account.driver),
							),
						)
					: loadServerSessionPick(account.driver, account.id);
				return {
					id,
					provider: account.id,
					driver: account.driver,
					pick,
					providerSessionId: openCode ? id : undefined,
					saveProviderState: codex
						? () =>
								Effect.gen(function* () {
									const inherited =
										(yield* readOption.value.getSessionMessagesWithParts(
											id,
										)).filter((message) => message.is_inherited === 1);
									const resumeFallbackDigest = renderForkDigest(inherited);
									yield* Effect.try({
										try: () =>
											writeCodexSessionIdentity(configDir, id, {
												threadId: codex.forkSource.threadId,
												codexHome: codex.home,
												cwd: codex.cwd,
												controllerPid: process.pid,
												forkSeedPending: false,
												resumeFallbackDigest,
												forkSource: {
													threadId: codex.forkSource.threadId,
													lastTurnId: codex.forkSource.lastTurnId,
												},
												inheritedThreadIds: codex.forkSource.inheritedThreadIds,
											}),
										catch: (cause) =>
											new SessionCommandError({
												operation: "session.forked.codex",
												cause,
											}),
									});
								})
						: undefined,
				};
			}
			const { account: nativeAccount, config, state } = native;
			const { lastRewindCommitSequence, instanceIds } = source;
			let selected:
				| {
						account: Extract<Account, { driver: "claude" }>;
						thread: NativeThread;
				  }
				| undefined;
			// Claude keeps a conversation per folder, so a fork into another
			// project never resumes the parent's.
			for (const instanceId of options?.intoProject ? [] : instanceIds) {
				const historical = yield* accounts.resolve({
					_tag: "Id",
					id: instanceId,
				});
				if (
					historical.driver === "claude" &&
					(options?.instanceId === undefined || historical.id === account.id)
				) {
					const thread = yield* state.nativeThread(
						parentSessionId,
						historical.id,
					);
					if (
						thread &&
						(thread.configDir === undefined ||
							sameClaudeLogin(
								{ configDir: thread.configDir, root: config.projectDir },
								{ configDir: historical.folder, root: config.projectDir },
							)) &&
						thread.firstSequence <= source.boundary.sequence &&
						source.boundary.sequence <= thread.deliveredThrough &&
						(!selected || thread.firstSequence > selected.thread.firstSequence)
					)
						selected = { account: historical, thread };
				}
			}
			const forkAccount = selected?.account ?? nativeAccount;
			const provider = forkAccount.id;
			const pick = yield* loadServerSessionPick(
				"claude",
				provider,
				sameDriver ? parent : undefined,
			);
			const thread = selected?.thread;
			const forkPointSequence = source.boundary.sequence;
			const parentThread =
				thread &&
				thread.firstSequence <= forkPointSequence &&
				forkPointSequence <= thread.deliveredThrough &&
				lastRewindCommitSequence <= thread.deliveredThrough
					? thread
					: undefined;
			const id = options?.sessionId ?? randomUUID();
			return {
				id,
				provider,
				driver: "claude" as const,
				pick,
				providerSessionId: undefined,
				// Preserve the native source selected for this cut. The child owns
				// no Claude transcript until shared turn preparation launches it.
				saveProviderState: () =>
					options?.intoProject
						? state.saveUpdates(id, [
								{ key: CLAUDE_FRESH_START_KEY, value: "true" },
							])
						: parentThread
							? state.saveUpdates(id, [
									{
										key: CLAUDE_FORK_SOURCE_KEY,
										value: JSON.stringify({
											instanceId: provider,
											resumeSessionId: parentThread.resumeSessionId,
											configDir: forkAccount.folder,
											messageId: source.boundary.messageId,
										}),
									},
								])
							: Effect.void,
			};
		});
		const { id, provider, pick } = fork;
		const forkPointEvent = source.boundary.messageId;
		// Persist the source and cut before announcing the child. Launch preparation
		// resolves a native transcript or hands off the copied canonical history.
		const publish = (providerSessionId = fork.providerSessionId) =>
			commitAndSignal.write((project) =>
				Effect.gen(function* () {
					yield* requireLiveCreationRefs({
						sessionId: id,
						title,
						provider,
						...forkPlacement(parentSessionId, Boolean(side)),
					});
					// Validate the cut under the same transaction that copies rows.
					const current = yield* readForkSource(parentSessionId, {
						messageId: source.boundary.messageId,
						sideThread: false,
					}).pipe(
						Effect.catchTag("ForkRefusal", (refusal) =>
							Effect.fail(forkRefusalError(parentSessionId, refusal)),
						),
						Effect.provideService(SqlClient.SqlClient, sql.value),
					);
					const created = yield* eventStore.value.appendBatch([
						canonicalEvent(
							"session.created",
							id,
							{
								sessionId: id,
								title,
								provider,
								...(providerSessionId !== undefined
									? { providerSessionId }
									: {}),
								...forkPlacement(parentSessionId, Boolean(side)),
								...(side
									? {
											permissionMode: "ask" as const,
											startInputId: side.inputId,
										}
									: {}),
								forkPointEvent,
								forkPointTimestamp: current.boundary.createdAt,
								forkPointMessageId: current.boundary.messageId,
								inheritsHistory: true,
							} satisfies Extract<
								SessionCommand,
								{ type: "session.created" }
							>["data"],
							{
								provider,
								createdAt: Date.now(),
								metadata: { source: "relay" },
							},
						),
						...sessionPickEvents(id, pick),
					]);
					yield* project(created);
					// Another project's fork starts at that project's main folder.
					if (workspace._tag === "Some" && !options?.intoProject)
						yield* workspace.value.inherit(id, parentSessionId, {
							project,
						});
					yield* inheritSurfacingMarks(parentSessionId, id).pipe(
						Effect.provideService(SqlClient.SqlClient, sql.value),
					);
					yield* inheritRead(parentSessionId, id).pipe(
						Effect.provideService(SqlClient.SqlClient, sql.value),
					);
					if (fork.saveProviderState) yield* fork.saveProviderState();
					// Ask applies before the row is announced, so no send can reach the
					// Side Thread first.
					if (side) yield* setPermissionMode(id, "ask");
					return current.boundary;
				}),
			);
		// OpenCode's session exists before the fork is announced, and the target's
		// stream waits on the creation gate until conduit owns the id. The seed
		// follows publication, which copies the turns it carries.
		const creationGate = yield* Effect.serviceOption(
			OpenCodeSessionCreationGateTag,
		);
		const ids = yield* Effect.serviceOption(OpenCodeSessionIds);
		const seeded = openCode
			? Effect.gen(function* () {
					const bind = Effect.tryPromise(() =>
						openCode.api.session.create({
							title,
							directory: openCode.directory,
						}),
					).pipe(
						Effect.mapError(
							(cause) =>
								new SessionCommandError({
									operation: "session.forked.upstream",
									cause,
								}),
						),
						Effect.flatMap((native) => publish(native.id)),
					);
					const published = yield* ids._tag === "Some"
						? ids.value.binding(bind)
						: bind;
					const inherited =
						(yield* readOption.value.getSessionMessagesWithParts(id)).filter(
							(message) => message.is_inherited === 1,
						);
					yield* Effect.tryPromise(() =>
						openCode.api.session.seed(
							id,
							openCodeForkSeedMessageId(id),
							renderForkDigest(inherited),
						),
					).pipe(
						Effect.mapError(
							(cause) =>
								new SessionCommandError({
									operation: "session.forked.seed",
									cause,
									message: "Could not give the fork its transcript",
								}),
						),
					);
					return published;
				})
			: publish();
		const launch =
			openCode && creationGate._tag === "Some"
				? creationGate.value.withPermits(1)(seeded)
				: seeded;
		const boundary = yield* workspace._tag === "Some"
			? workspace.value.withLaunch(id, launch)
			: launch;
		// The copied turns were the parent's to read, so the fork starts seen up
		// to its last imported turn end rather than with a dot. SessionAttention
		// caps at the committed turn end, so this has to follow the commit.
		yield* markSeen(id, Number.MAX_SAFE_INTEGER).pipe(
			Effect.provideService(EventStoreEffectTag, eventStore.value),
			Effect.provideService(ProjectionRunnerEffectTag, projections.value),
			Effect.provideService(SqlClient.SqlClient, sql.value),
		);
		const now = Date.now();
		return {
			id,
			title,
			time: { created: now, updated: now },
			provider: fork.driver,
			forkMessageId: forkPointEvent,
			forkPointTimestamp: boundary.createdAt,
		};
	});

/** Keep the parent's mapping stable; publication also locks the fresh child. */
export const forkSession = (
	parentSessionId: string,
	options?: {
		messageId?: string;
		instanceId?: string;
		side?: { title: string; inputId: string };
		/** Another project's parts; the fork is written into that project. */
		into?: Context.Context<ProjectSessionManagerParts>;
		/** The fork's id, chosen by a caller that made its worktree first (82tn.54). */
		sessionId?: string;
	},
) =>
	Effect.gen(function* () {
		yield* admitOrRefuse(parentSessionId, { kind: "fork" });
		const workspace = yield* Effect.serviceOption(SessionWorkspaceTag);
		const { into, ...forkOptions } = options ?? {};
		// Admission and the parent's launch lock stay with the parent's project.
		const fork = into
			? forkSessionInWorkspace(parentSessionId, {
					...forkOptions,
					intoProject: true,
				}).pipe(Effect.provide(into))
			: forkSessionInWorkspace(parentSessionId, forkOptions);
		return yield* workspace._tag === "Some"
			? workspace.value.withLaunch(parentSessionId, fork)
			: fork;
	}).pipe(Effect.scoped);
