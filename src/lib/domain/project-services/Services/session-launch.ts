// Session Launch: a session from the send that starts it to ready. It chooses the session id and
// composes each module's own write into the launch's commit: the session command its creation,
// the draft its promotion, the inbox its first message's admission. It never touches providers.

import { Effect, Fiber, Option } from "effect";
import type { Account } from "../../../contracts/account.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { sessionInputRequest } from "../../../handlers/prompt.js";
import {
	type CommitAndSignalProject,
	makeCommitAndSignal,
} from "../../../persistence/effect/commit-and-signal.js";
import { EventStoreEffectTag } from "../../../persistence/effect/event-store-effect.js";
import { canonicalEvent } from "../../../persistence/events.js";
import type { TurnSettings } from "../../../provider/turn-settings.js";
import type { ProviderCall } from "../../../provider/types.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { publishSessionCreated } from "../../daemon/Services/daemon-pubsub.js";
import { DraftPreWarmTag } from "./draft-prewarm.js";
import { InputDraftsTag } from "./input-drafts.js";
import { ConfigTag } from "./services.js";
import {
	applySessionCommand,
	normalizeSessionTitle,
} from "./session-command.js";
import { inputSessionId, SessionInboxTag } from "./session-inbox.js";
import { SessionManagerError } from "./session-manager-error.js";
import { createLocalSessionId } from "./session-manager-service.js";
import { clearSession, setPermissionMode } from "./session-overrides-state.js";

/** A send from a draft into a new session in the project folder itself. */
export interface LocalLaunchPlan {
	readonly kind: "local";
	/** The browser that sent it. */
	readonly originId: string;
	readonly title?: string;
	readonly account: Account;
	readonly pick: TurnSettings;
	readonly permissionMode: SessionPermissionMode;
	readonly draft: {
		readonly id: string;
		/** The composer's text when sent; the promotion tells the draft's other composers. */
		readonly text: string;
		/** The draft's launch settings: a session prewarmed with the same key is adopted. */
		readonly launchKey?: string;
		/** Ends an adopted prewarmed session's runner if the launch fails. */
		readonly prewarmCall?: Omit<ProviderCall, "sessionId">;
	};
	readonly firstMessage?: {
		/** A retry with the same id returns the session it already started. */
		readonly inputId: string;
		readonly text: string;
		/** The composer text before command and reference expansion. */
		readonly draftText?: string | undefined;
		readonly attachmentIds?: readonly string[] | undefined;
	};
}

/**
 * Launch a session: its first commit holds the session with its launch, the launch's ready
 * mark, the first message's admission and the draft's promotion. A draft already sent is
 * refused there, so nothing is recorded. Runs to completion whether or not the caller waits.
 */
export const launch = (plan: LocalLaunchPlan) =>
	Effect.forkDetach(launchLocal(plan)).pipe(Effect.flatMap(Fiber.join));

const launchLocal = (plan: LocalLaunchPlan) =>
	Effect.gen(function* () {
		const driver = PROVIDER_DRIVERS[plan.account.driver];
		if (!driver.usesLocalSessions && !driver.runsOpenCodeServer)
			return yield* new SessionManagerError({
				operation: "createSession",
				cause: `Driver "${plan.account.driver}" does not support session creation`,
			});
		const commit = yield* makeCommitAndSignal;
		const { sessionId, discardReserved } = yield* reserveSession(plan);
		const launched = yield* commit
			.write(writeLaunch(plan, sessionId))
			.pipe(
				Effect.onError(() =>
					Effect.andThen(clearSession(sessionId), discardReserved),
				),
			);
		if (launched.published === undefined) {
			yield* discardReserved;
			return { sessionId: launched.sessionId };
		}
		yield* publishSessionCreated(sessionId);
		yield* launched.published;
		return { sessionId };
	}).pipe(Effect.withSpan("session.launch"));

/** The draft's prewarmed session when its launch settings match, else a new id. */
const reserveSession = (plan: LocalLaunchPlan) =>
	Effect.gen(function* () {
		const { draft } = plan;
		const prewarm = yield* Effect.serviceOption(DraftPreWarmTag);
		// A mismatched or missing key discards the reservation instead of adopting it.
		const reserved = Option.isSome(prewarm)
			? yield* prewarm.value.take(plan.originId, draft.id, draft.launchKey)
			: undefined;
		return reserved === undefined || Option.isNone(prewarm)
			? { sessionId: createLocalSessionId(), discardReserved: Effect.void }
			: {
					sessionId: reserved,
					discardReserved: prewarm.value.discardSession(
						reserved,
						draft.prewarmCall && { ...draft.prewarmCall, sessionId: reserved },
					),
				};
	});

/**
 * The launch's commit. A first message already admitted returns the session it reached and
 * writes nothing; otherwise each module joins its own write and returns its publication.
 */
const writeLaunch =
	(plan: LocalLaunchPlan, sessionId: string) =>
	(project: CommitAndSignalProject) =>
		Effect.gen(function* () {
			const { account, draft, firstMessage } = plan;
			const known =
				firstMessage && (yield* inputSessionId(firstMessage.inputId));
			if (known) return { sessionId: known, published: undefined };
			const config = yield* ConfigTag;
			const eventStore = yield* EventStoreEffectTag;
			const drafts = yield* InputDraftsTag;
			const opencode = PROVIDER_DRIVERS[account.driver].runsOpenCodeServer;
			const now = Date.now();
			yield* applySessionCommand(
				{
					type: "session.created",
					data: {
						sessionId,
						title: normalizeSessionTitle(plan.title),
						provider: account.id,
						permissionMode: plan.permissionMode,
						launch: { kind: "local", startedAt: now },
						...(opencode && { driver: account.driver }),
					},
				},
				{
					project,
					pick: plan.pick,
					upstreamAdapter: null,
					// An OpenCode session's first turn creates its native session here.
					...(opencode && { nativeDirectory: config.projectDir }),
				},
			);
			yield* project(
				yield* eventStore.appendBatch([
					canonicalEvent("session.launch_ready", sessionId, {
						sessionId,
						readyAt: now,
					}),
				]),
			);
			yield* setPermissionMode(sessionId, plan.permissionMode);
			const promoted = yield* drafts.promote(
				{ draft: draft.id },
				sessionId,
				draft.text,
				{ project },
			);
			const admitted = yield* admitFirstMessage(plan, sessionId, project);
			return { sessionId, published: Effect.andThen(promoted, admitted) };
		});

/** The first message's admission, joined to the launch's commit. */
const admitFirstMessage = (
	{ originId, firstMessage }: LocalLaunchPlan,
	sessionId: string,
	project: CommitAndSignalProject,
) =>
	Effect.gen(function* () {
		if (!firstMessage) return Effect.void;
		const inbox = yield* SessionInboxTag;
		return yield* inbox.admit(
			{
				clientId: originId,
				sessionId,
				inputId: firstMessage.inputId,
				delivery: "queue",
				draft: {
					key: { session: sessionId },
					text: firstMessage.draftText ?? firstMessage.text,
					attachmentIds: firstMessage.attachmentIds ?? [],
				},
				request: yield* sessionInputRequest(sessionId, firstMessage.text),
			},
			{ project },
		);
	});
