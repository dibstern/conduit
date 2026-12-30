import { createHash } from "node:crypto";
import {
	Context,
	Data,
	Duration,
	Effect,
	Layer,
	Option,
	RcMap,
	Semaphore,
	Stream,
} from "effect";
import type { Rpc } from "effect/rpc";
import type { SqlError } from "effect/sql/SqlError";
import { type Account, AccountIdSchema } from "../../../contracts/account.js";
import { McpTokenCeilingSchema } from "../../../contracts/mcp-access.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
import type { SteerBlocker } from "../../../contracts/stored-event.js";
import type {
	AnswerQuestion,
	CancelSession,
	CreateSession,
	SubmitInput,
} from "../../../contracts/ws-rpc.js";
import { connectedOpenCodeProviders } from "../../../handlers/model.js";
import type { StoredEvent } from "../../../persistence/events.js";
import type {
	ThreadReadInput,
	ThreadReadResult,
} from "../../../provider/conduit-tools.js";
import {
	readFamilyPrompt,
	readSessionState,
	type SessionState,
	type SessionStateRead,
	sessionStateOf,
	stateReachOf,
} from "../../../session/session-state.js";
import type {
	ProviderInfo,
	SessionPermissionMode,
} from "../../../shared-types.js";
import {
	type DaemonSessionQueryNotSupported,
	type DaemonSessionQueryServiceError,
	DaemonSessionQueryServiceTag,
} from "../../project-services/Services/daemon-session-query-service.js";
import {
	loadModelCatalog,
	providerFromCatalog,
} from "../../project-services/Services/model-catalog.js";
import { OpenCodeModelServiceTag } from "../../project-services/Services/services.js";
import { SessionEventBusTag } from "../../project-services/Services/session-event-bus.js";
import { getPermissionMode } from "../../project-services/Services/session-manager-permission-mode.js";
import { AccountDirectory } from "./account-directory.js";
import { Admission, type Draining } from "./admission.js";
import { allProjects, ProjectRegistryTag } from "./project-registry-service.js";
import {
	ProjectServices,
	type ProjectServicesError,
} from "./project-services.js";
import { ProviderAdapters } from "./provider-adapters.js";
import {
	SessionDirectory,
	type SessionDirectoryReadError,
} from "./session-directory.js";

/**
 * Who is orchestrating: an MCP token, or a session using in-session tools (access
 * "drive", ceiling read from the session's current mode at call time).
 */
export type Caller =
	| {
			readonly kind: "token";
			readonly tokenId: string;
			readonly access: "read" | "drive";
			readonly ceiling: SessionPermissionMode;
	  }
	| { readonly kind: "session"; readonly sessionId: string };

export interface OrchestratedProject {
	readonly slug: string;
	readonly name: string;
	readonly folders: readonly string[];
}

export type OrchestratedSession = {
	readonly id: string;
	readonly title: string;
	readonly state: SessionState;
	/** The account id, as capabilities lists it. */
	readonly provider: string | null;
	readonly model: string | null;
	/** The token name or session id that launched it; null for a session nobody launched. */
	readonly launchedBy: string | null;
};

export type Capabilities = {
	readonly providers: readonly {
		readonly id: string;
		readonly driver: Account["driver"];
		readonly name: string;
		readonly isDefault: boolean;
		/**
		 * The account's models grouped by vendor, as the browser's model picker lists
		 * them; each model's effort choices are its `variants`.
		 */
		readonly vendors: readonly ProviderInfo[];
	}[];
	/** Lowest to highest. */
	readonly permissionModes: readonly SessionPermissionMode[];
	/** The highest mode this Caller may launch or steer with; absent for a session Caller. */
	readonly ceiling?: SessionPermissionMode;
};

export class UnknownProject extends Data.TaggedError("UnknownProject")<{
	readonly projectSlug: string;
}> {
	override get message(): string {
		return `No Project "${this.projectSlug}"`;
	}
}

export class UnknownSession extends Data.TaggedError("UnknownSession")<{
	readonly sessionId: string;
}> {
	override get message(): string {
		return `No session "${this.sessionId}"`;
	}
}

export class UnknownInput extends Data.TaggedError("UnknownInput")<{
	readonly sessionId: string;
	readonly inputId: string;
}> {
	override get message(): string {
		return `Session "${this.sessionId}" never admitted input "${this.inputId}"`;
	}
}

export class Forbidden extends Data.TaggedError("Forbidden")<{
	readonly action: string;
}> {
	override get message(): string {
		return `A read token cannot ${this.action}`;
	}
}

export class AboveCeiling extends Data.TaggedError("AboveCeiling")<{
	readonly permissionMode: SessionPermissionMode;
	readonly ceiling: SessionPermissionMode;
}> {
	override get message(): string {
		return `Permission mode "${this.permissionMode}" is above your ceiling "${this.ceiling}"`;
	}
}

export class UnknownModel extends Data.TaggedError("UnknownModel")<{
	readonly provider: string;
	readonly model: string;
}> {
	override get message(): string {
		return `Provider "${this.provider}" offers no model "${this.model}" in this Project; conduit_capabilities lists them`;
	}
}

export class NeedsAnswer extends Data.TaggedError("NeedsAnswer")<{
	readonly sessionId: string;
	readonly toolId: string;
	readonly questions: unknown;
}> {
	override get message(): string {
		return `Session "${this.sessionId}" waits on an AskUserQuestion, which a message would end unanswered: answer toolId "${this.toolId}" with conduit_session_answer first. Questions: ${JSON.stringify(this.questions)}`;
	}
}

export class SteerRefused extends Data.TaggedError("SteerRefused")<{
	readonly reason: SteerBlocker;
}> {
	override get message(): string {
		return `The session cannot take a steer now (${this.reason}), so nothing was sent; send without steer to queue it`;
	}
}

export class NotAQuestion extends Data.TaggedError("NotAQuestion")<{
	readonly toolId: string;
	readonly toolName: string | null;
}> {
	override get message(): string {
		return `"${this.toolId}" is ${this.toolName === "ExitPlanMode" ? "a plan approval" : "a permission prompt"}, which only a person answers in conduit`;
	}
}

export class UnknownQuestion extends Data.TaggedError("UnknownQuestion")<{
	readonly sessionId: string;
	readonly toolId: string;
}> {
	override get message(): string {
		return `No open question "${this.toolId}" in session "${this.sessionId}" or its child sessions`;
	}
}

export type LaunchInput = {
	readonly projectSlug: string;
	/** The first Run Input's text. */
	readonly brief: string;
	/** An account id, as capabilities lists it. */
	readonly provider: string;
	readonly model: string;
	readonly options?:
		| {
				readonly variant?: string | undefined;
				readonly contextWindow?: string | undefined;
		  }
		| undefined;
	/** Defaults to the Caller's ceiling. */
	readonly permissionMode?: SessionPermissionMode | undefined;
	/** A New worktree by default, as the browser offers it. */
	readonly workspace?: "worktree" | "local" | undefined;
	/** The New worktree's base branch. */
	readonly baseBranch?: string | undefined;
	readonly title?: string | undefined;
	/** false keeps the launching token's webhook quiet for this session; recorded on session.created. */
	readonly notify?: boolean | undefined;
	/** The Caller's key for this launch: a retry with it returns the same ids. */
	readonly clientRequestId: string;
};

/**
 * The browser's own new-session, send, answer and Stop commands, run in a Project
 * as /rpc runs them. Orchestration changes sessions only through these, never a
 * provider adapter.
 */
export class BrowserCommands extends Context.Service<
	BrowserCommands,
	{
		/** CreateSession, with the session's id chosen and its launcher and notify recorded. */
		readonly createSession: (
			request: Rpc.Payload<typeof CreateSession>,
			launch: {
				readonly sessionId: string;
				readonly launchedBy: string;
				readonly notify?: boolean | undefined;
			},
		) => Effect.Effect<
			Rpc.Success<typeof CreateSession>,
			Rpc.Error<typeof CreateSession>
		>;
		readonly submitInput: (
			projectSlug: string,
			request: Rpc.Payload<typeof SubmitInput>,
		) => Effect.Effect<
			Rpc.Success<typeof SubmitInput>,
			Rpc.Error<typeof SubmitInput>
		>;
		/** Whether the Project already holds this input id, queued or sent: input.submit's own dedupe read. */
		readonly admitted: (
			projectSlug: string,
			inputId: string,
		) => Effect.Effect<boolean, Rpc.Error<typeof SubmitInput>>;
		readonly answerQuestion: (
			request: Rpc.Payload<typeof AnswerQuestion>,
		) => Effect.Effect<
			Rpc.Success<typeof AnswerQuestion>,
			Rpc.Error<typeof AnswerQuestion>
		>;
		/** The browser's Stop: it returns once the active Run has ended. */
		readonly cancelSession: (
			projectSlug: string,
			request: Rpc.Payload<typeof CancelSession>,
		) => Effect.Effect<
			Rpc.Success<typeof CancelSession>,
			Rpc.Error<typeof CancelSession>
		>;
	}
>()("BrowserCommands") {}

/**
 * The single owner of session orchestration rules. Every access and ceiling
 * check lives here; the /mcp route and in-session tools only build a Caller.
 * Read and drive tokens may use every read below.
 */
export interface SessionOrchestrationService {
	/** Every Project; any Caller may list them. */
	readonly listProjects: (
		caller: Caller,
	) => Effect.Effect<readonly OrchestratedProject[]>;
	/** What a launch in the Project may pick: providers and models are found in its folders. */
	readonly capabilities: (
		caller: Caller,
		scope: { readonly projectSlug: string },
	) => Effect.Effect<Capabilities, UnknownProject | ProjectServicesError>;
	/** One Project's top-level sessions. */
	readonly listSessions: (
		caller: Caller,
		filter: {
			readonly projectSlug: string;
			readonly state?: SessionState | undefined;
			readonly launchedByMe?: boolean | undefined;
		},
	) => Effect.Effect<
		readonly OrchestratedSession[],
		| UnknownProject
		| DaemonSessionQueryServiceError
		| DaemonSessionQueryNotSupported
	>;
	/** Any session's history, a page at a time, as conduit_thread_read reads it. */
	readonly readSession: (
		caller: Caller,
		read: ThreadReadInput & { readonly sessionId: string },
	) => Effect.Effect<
		ThreadReadResult,
		UnknownSession | SessionDirectoryReadError | ProjectServicesError
	>;
	/**
	 * Start a top-level session and send it the brief, as the browser's New
	 * session and send do. Drive Callers only, at or below their ceiling. A
	 * retry with the same clientRequestId returns the same ids and sends nothing.
	 */
	readonly launch: (
		caller: Caller,
		input: LaunchInput,
	) => Effect.Effect<
		{ readonly sessionId: string; readonly inputId: string },
		| Forbidden
		| AboveCeiling
		| UnknownProject
		| UnknownSession
		| UnknownModel
		| Draining
		| SessionDirectoryReadError
		| ProjectServicesError
		| SqlError
		| Rpc.Error<typeof CreateSession>
		| Rpc.Error<typeof SubmitInput>
	>;
	/**
	 * Wait until the session needs a person or is idle, at most timeoutSeconds (default 60, at
	 * most 300), then report its state; still running at the timeout. After an input, idle only
	 * once that input's Run has ended. Any Caller may wait.
	 */
	readonly wait: (
		caller: Caller,
		input: {
			readonly sessionId: string;
			readonly afterInputId?: string | undefined;
			readonly timeoutSeconds?: number | undefined;
		},
	) => Effect.Effect<
		SessionStateRead,
		| UnknownSession
		| UnknownInput
		| SessionDirectoryReadError
		| ProjectServicesError
		| SqlError
	>;
	/**
	 * Send a session a message, as the browser's send does: queued while it runs, or a Steer.
	 * Drive Callers only, on a session whose current mode is at most their ceiling. Refused
	 * while an AskUserQuestion is open in its family. A retry with the same clientRequestId
	 * returns the same inputId and sends nothing.
	 */
	readonly send: (
		caller: Caller,
		input: {
			readonly sessionId: string;
			readonly message: string;
			readonly steer?: boolean | undefined;
			readonly clientRequestId: string;
		},
	) => Effect.Effect<
		{ readonly inputId: string },
		| DriveRefusal
		| NeedsAnswer
		| SteerRefused
		| Draining
		| SqlError
		| Rpc.Error<typeof SubmitInput>
	>;
	/**
	 * Answer an open AskUserQuestion in the session or a child, as the browser's answer
	 * does. A retry after the answer, with the same clientRequestId, succeeds again.
	 */
	readonly answer: (
		caller: Caller,
		input: {
			readonly sessionId: string;
			readonly toolId: string;
			readonly answers: Readonly<Record<string, string>>;
			readonly clientRequestId: string;
		},
	) => Effect.Effect<
		{ readonly ok: true },
		| DriveRefusal
		| NotAQuestion
		| UnknownQuestion
		| SqlError
		| Rpc.Error<typeof AnswerQuestion>
	>;
	/** Stop the session's active Run, as the browser's Stop does; idle is a no-op. */
	readonly interrupt: (
		caller: Caller,
		input: { readonly sessionId: string; readonly clientRequestId: string },
	) => Effect.Effect<
		{ readonly ok: true },
		DriveRefusal | SqlError | Rpc.Error<typeof CancelSession>
	>;
}

/** Why a Caller may not drive a session: send to, answer or interrupt it. */
type DriveRefusal =
	| Forbidden
	| AboveCeiling
	| UnknownSession
	| SessionDirectoryReadError
	| ProjectServicesError;

export class SessionOrchestration extends Context.Service<
	SessionOrchestration,
	SessionOrchestrationService
>()("SessionOrchestration") {}

/** Who launched, as launchedBy records it and launchedByMe compares it. */
const launcherOf = (caller: Caller) =>
	caller.kind === "token" ? caller.tokenId : caller.sessionId;

/** The originId a launch's browser commands carry, which the rate limiter keys on. */
const originOf = (caller: Caller) => `mcp:${caller.kind}:${launcherOf(caller)}`;

export const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** A UUID's shape, as the browser's input and command ids have. */
export const uuidOf = (hex: string) =>
	[
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20, 32),
	].join("-");

/** A launch's ids, the same for every retry of one Caller's clientRequestId. */
const launchIds = (caller: Caller, clientRequestId: string) => {
	const hex = sha256(
		`${caller.kind}:${launcherOf(caller)}\0${clientRequestId}`,
	);
	// createLocalSessionId's shape.
	return {
		sessionId: `ses_${hex.slice(0, 32)}`,
		inputId: uuidOf(hex.slice(32)),
	};
};

/**
 * A send's input id, or an answer's or interrupt's command id: the same for every retry of one
 * Caller's clientRequestId on one session. The tool keeps a send's input id from ever being an
 * interrupt's command id.
 */
const commandIdOf = (
	caller: Caller,
	tool: "send" | "answer" | "interrupt",
	sessionId: string,
	clientRequestId: string,
) =>
	uuidOf(
		sha256(
			`${caller.kind}:${launcherOf(caller)}\0${tool}\0${sessionId}\0${clientRequestId}`,
		),
	);

/** plan and dontAsk rank with ask: a person still approves every edit. */
const rank = (mode: SessionPermissionMode) =>
	Math.max(
		0,
		McpTokenCeilingSchema.literals.findIndex((ordered) => ordered === mode),
	);

/** The account's models grouped by vendor, as the browser's model picker lists them. */
const vendorsOf = (account: Account) =>
	Effect.gen(function* () {
		if (PROVIDER_DRIVERS[account.driver].catalogSource === "discovery") {
			const models = yield* loadModelCatalog(account.driver, account.id);
			return models.length > 0
				? [providerFromCatalog(models, account.driver)]
				: [];
		}
		// A cold server reports no models, so borrow it for the call.
		const listed = yield* (yield* OpenCodeModelServiceTag).listProviders({
			instanceId: account.id,
			startIfStopped: true,
		});
		return connectedOpenCodeProviders(listed);
	});

export const SessionOrchestrationLive = Layer.effect(
	SessionOrchestration,
	Effect.gen(function* () {
		const registry = yield* ProjectRegistryTag;
		const accounts = yield* AccountDirectory;
		const sessions = yield* DaemonSessionQueryServiceTag;
		const directory = yield* SessionDirectory;
		const projects = yield* ProjectServices;
		const { readThread } = yield* ProviderAdapters;
		const commands = yield* BrowserCommands;
		const bus = yield* SessionEventBusTag;
		const admission = yield* Admission;
		// One launch per derived session id at a time, so a racing retry waits and then finds it.
		const launches = yield* RcMap.make({
			lookup: (_sessionId: string) => Semaphore.make(1),
		});

		const listProjects = () =>
			allProjects.pipe(
				Effect.provideService(ProjectRegistryTag, registry),
				Effect.map((all) =>
					all
						.filter(({ slug }) => slug !== SCRATCH_PROJECT_SLUG)
						.map(({ slug, title, folders }) => ({
							slug,
							name: title,
							folders,
						})),
				),
			);
		const requireProject = (projectSlug: string) =>
			listProjects().pipe(
				Effect.flatMap((all) =>
					all.some(({ slug }) => slug === projectSlug)
						? Effect.void
						: Effect.fail(new UnknownProject({ projectSlug })),
				),
			);
		const ceilingOf = (caller: Caller) =>
			Effect.gen(function* () {
				if (caller.kind === "token") return caller.ceiling;
				// A session may launch at its current mode, read now, never above it.
				const slug = yield* directory.projectOf(caller.sessionId);
				if (Option.isNone(slug))
					return yield* new UnknownSession({ sessionId: caller.sessionId });
				return yield* getPermissionMode(caller.sessionId).pipe(
					Effect.provide(yield* projects.open(slug.value)),
				);
			});
		/**
		 * The session's Project, once the Caller may drive the session: a drive Caller whose
		 * ceiling is at least the session's current mode, read now.
		 */
		const drivable = (caller: Caller, sessionId: string, action: string) =>
			Effect.gen(function* () {
				if (caller.kind === "token" && caller.access === "read")
					return yield* new Forbidden({ action });
				const slug = yield* directory.projectOf(sessionId);
				if (Option.isNone(slug))
					return yield* new UnknownSession({ sessionId });
				const project = yield* projects.open(slug.value);
				const withinCeiling = (id: string) =>
					Effect.gen(function* () {
						const permissionMode = yield* getPermissionMode(id).pipe(
							Effect.provide(project),
						);
						const ceiling = yield* ceilingOf(caller);
						if (rank(permissionMode) > rank(ceiling))
							return yield* new AboveCeiling({ permissionMode, ceiling });
					});
				yield* withinCeiling(sessionId);
				// The session's state there; UnknownSession once it is gone.
				const state = readSessionState(sessionId).pipe(
					Effect.provide(project),
					Effect.flatMap((read) =>
						typeof read === "string"
							? Effect.fail(new UnknownSession({ sessionId }))
							: Effect.succeed(read),
					),
				);
				return { slug: slug.value, project, state, withinCeiling };
			});
		const createLaunched = (
			caller: Caller,
			input: LaunchInput,
			sessionId: string,
			permissionMode: SessionPermissionMode,
		) =>
			Effect.gen(function* () {
				const account = (yield* accounts.list).find(
					({ id }) => id === input.provider,
				);
				const project = yield* projects.open(input.projectSlug);
				// The vendor capabilities lists the model under, as the browser's picker sends it.
				const vendor =
					account &&
					(yield* vendorsOf(account).pipe(
						Effect.orElseSucceed((): ProviderInfo[] => []),
						Effect.provide(project),
					)).find(({ models }) =>
						models.some(
							({ id, routingOptions }) =>
								id === input.model ||
								routingOptions?.some(({ value }) => value === input.model),
						),
					);
				if (!account || !vendor)
					return yield* new UnknownModel({
						provider: input.provider,
						model: input.model,
					});
				yield* commands.createSession(
					{
						_tag: "CreateSession",
						projectSlug: input.projectSlug,
						originId: originOf(caller),
						instanceId: AccountIdSchema.make(account.id),
						accountRef: { _tag: "Id", id: account.id },
						permissionMode,
						model: {
							modelId: input.model,
							providerId: vendor.id,
							variant: input.options?.variant,
							contextWindow: input.options?.contextWindow,
						},
						newWorktree: input.workspace !== "local",
						worktreeBase: input.baseBranch,
						title: input.title,
					},
					{ sessionId, launchedBy: launcherOf(caller), notify: input.notify },
				);
			});

		return SessionOrchestration.of({
			listProjects,
			capabilities: (caller, { projectSlug }) =>
				Effect.gen(function* () {
					yield* requireProject(projectSlug);
					// The browser's catalog source, which discovers in the Project's folders.
					const project = yield* projects.open(projectSlug);
					const providers = yield* Effect.forEach(
						yield* accounts.list,
						(account) =>
							vendorsOf(account).pipe(
								// A failed discovery lists the account with no vendors.
								Effect.orElseSucceed((): ProviderInfo[] => []),
								Effect.map((vendors) => ({
									id: account.id,
									driver: account.driver,
									name: account.name,
									isDefault: account.isDefault,
									vendors,
								})),
								Effect.provide(project),
							),
						{ concurrency: "unbounded" },
					);
					return {
						providers,
						permissionModes: McpTokenCeilingSchema.literals,
						...(caller.kind === "token" ? { ceiling: caller.ceiling } : {}),
					};
				}),
			listSessions: (caller, { projectSlug, state, launchedByMe }) =>
				Effect.gen(function* () {
					yield* requireProject(projectSlug);
					const me = launcherOf(caller);
					const { sessions: rows } = yield* sessions.list({
						scope: projectSlug,
						roots: true,
					});
					return rows
						.map(
							(row): OrchestratedSession => ({
								id: row.id,
								title: row.title,
								state: sessionStateOf(
									row.pendingPermissionCount ?? 0,
									row.pendingQuestionCount ?? 0,
									row.status !== "idle",
								),
								provider: row.accountId,
								model: row.model?.model ?? null,
								launchedBy: row.launchedBy ?? null,
							}),
						)
						.filter(
							(session) =>
								(state === undefined || session.state === state) &&
								(!launchedByMe || session.launchedBy === me),
						);
				}),
			readSession: (_caller, { sessionId, ...input }) =>
				Effect.gen(function* () {
					const slug = yield* directory.projectOf(sessionId);
					if (Option.isNone(slug))
						return yield* new UnknownSession({ sessionId });
					// The reader serves only a Project whose services have started.
					yield* projects.open(slug.value);
					const page = yield* readThread(sessionId, input);
					return "code" in page && page.code === "SessionGone"
						? yield* new UnknownSession({ sessionId })
						: page;
				}),
			launch: (caller, input) =>
				Effect.gen(function* () {
					if (caller.kind === "token" && caller.access === "read")
						return yield* new Forbidden({ action: "launch sessions" });
					const ceiling = yield* ceilingOf(caller);
					const permissionMode = input.permissionMode ?? ceiling;
					if (rank(permissionMode) > rank(ceiling))
						return yield* new AboveCeiling({ permissionMode, ceiling });
					yield* requireProject(input.projectSlug);
					const ids = launchIds(caller, input.clientRequestId);
					const launch = Effect.gen(function* () {
						const existing = yield* directory.projectOf(ids.sessionId);
						const projectSlug = Option.getOrElse(
							existing,
							() => input.projectSlug,
						);
						// input.submit rate-limits before it dedupes, so a retry whose brief is
						// admitted returns here; one that crashed before the send sends it now.
						if (
							Option.isSome(existing) &&
							(yield* commands.admitted(projectSlug, ids.inputId))
						)
							return ids;
						// One start for both steps, so a drain never leaves a session without its brief.
						yield* admission.start(
							Effect.gen(function* () {
								if (Option.isNone(existing))
									yield* createLaunched(
										caller,
										input,
										ids.sessionId,
										permissionMode,
									);
								yield* commands.submitInput(projectSlug, {
									_tag: "input.submit",
									sessionId: ids.sessionId,
									inputId: ids.inputId,
									text: input.brief,
									delivery: "queue",
									originId: originOf(caller),
								});
							}),
						);
						return ids;
					});
					return yield* Effect.scoped(
						Effect.flatMap(RcMap.get(launches, ids.sessionId), (lock) =>
							lock.withPermits(1)(launch),
						),
					);
				}),
			wait: (_caller, { sessionId, afterInputId, timeoutSeconds }) =>
				Effect.scoped(
					Effect.gen(function* () {
						// Subscribed before the first read: a change committed after it wakes the wait.
						const changes = yield* bus.subscribe();
						const read = Effect.gen(function* () {
							const slug = yield* directory.projectOf(sessionId);
							if (Option.isNone(slug))
								return yield* new UnknownSession({ sessionId });
							const state = yield* readSessionState(
								sessionId,
								afterInputId,
							).pipe(Effect.provide(yield* projects.open(slug.value)));
							if (state === "UnknownSession")
								return yield* new UnknownSession({ sessionId });
							return state === "UnknownInput"
								? yield* new UnknownInput({
										sessionId,
										inputId: afterInputId ?? "",
									})
								: state;
						});
						const first = yield* read;
						if (first.state !== "running") return first;
						// Any session's prompt may be a descendant's, which is this session's.
						const touches = ({ sessionId: id, type }: StoredEvent) => {
							const reach = stateReachOf(type);
							return (
								reach === "lineage" || (reach === "session" && id === sessionId)
							);
						};
						const settled = yield* changes.pipe(
							Stream.chunks,
							Stream.filter((events) => events.some(touches)),
							Stream.mapEffect(() => read),
							Stream.filter(({ state }) => state !== "running"),
							Stream.runHead,
							Effect.timeoutOption(
								Duration.seconds(
									Math.min(Math.max(timeoutSeconds ?? 60, 0), 300),
								),
							),
						);
						// At the timeout, the latest state: still running, or gone.
						return Option.isSome(settled) && Option.isSome(settled.value)
							? settled.value.value
							: yield* read;
					}),
				),
			send: (caller, { sessionId, message, steer, clientRequestId }) =>
				Effect.gen(function* () {
					const { slug, state } = yield* drivable(
						caller,
						sessionId,
						"send messages",
					);
					const inputId = commandIdOf(
						caller,
						"send",
						sessionId,
						clientRequestId,
					);
					// input.submit rate-limits before it dedupes, so a retry whose input is admitted returns here.
					if (yield* commands.admitted(slug, inputId)) return { inputId };
					// A message ends a Claude session's open question unanswered, so it waits for the answer.
					const { openQuestions } = yield* state;
					if (openQuestions)
						return yield* new NeedsAnswer({ sessionId, ...openQuestions });
					const sent = yield* admission.start(
						commands.submitInput(slug, {
							_tag: "input.submit",
							sessionId,
							inputId,
							text: message,
							delivery: steer ? "steer" : "queue",
							originId: originOf(caller),
						}),
					);
					return sent.ok
						? { inputId }
						: yield* new SteerRefused({ reason: sent.reason });
				}),
			answer: (caller, { sessionId, toolId, answers, clientRequestId }) =>
				Effect.gen(function* () {
					const { slug, project, withinCeiling } = yield* drivable(
						caller,
						sessionId,
						"answer questions",
					);
					const prompt = yield* readFamilyPrompt(sessionId, toolId).pipe(
						Effect.provide(project),
					);
					if (!prompt) return yield* new UnknownQuestion({ sessionId, toolId });
					if (prompt.type !== "question")
						return yield* new NotAQuestion({
							toolId,
							toolName: prompt.tool_name,
						});
					// The answer resumes the question's own session, which may be a child above the ceiling.
					yield* withinCeiling(prompt.session_id);
					// The browser's answer finds the question's own session, a child's included, and
					// takes a retry of the command that answered it as that answer.
					yield* commands
						.answerQuestion({
							_tag: "AnswerQuestion",
							projectSlug: slug,
							originId: originOf(caller),
							commandId: commandIdOf(
								caller,
								"answer",
								sessionId,
								clientRequestId,
							),
							toolId,
							answers,
						})
						.pipe(
							Effect.mapError((error) =>
								prompt.status === "resolved"
									? new UnknownQuestion({ sessionId, toolId })
									: error,
							),
						);
					return { ok: true } as const;
				}),
			interrupt: (caller, { sessionId, clientRequestId }) =>
				Effect.gen(function* () {
					const { slug, state } = yield* drivable(
						caller,
						sessionId,
						"interrupt sessions",
					);
					// Nothing to stop, or a retry once its Stop ended the Run.
					if ((yield* state).state === "idle") return { ok: true } as const;
					// A retry during the Stop carries its command id, which the engine accepts once.
					yield* commands.cancelSession(slug, {
						_tag: "CancelSession",
						sessionId,
						commandId: commandIdOf(
							caller,
							"interrupt",
							sessionId,
							clientRequestId,
						),
					});
					return { ok: true } as const;
				}),
		});
	}),
);
