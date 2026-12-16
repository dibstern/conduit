import { createHash } from "node:crypto";
import { Context, Data, Effect, Layer, Option, RcMap, Semaphore } from "effect";
import type { Rpc } from "effect/rpc";
import { type Account, AccountIdSchema } from "../../../contracts/account.js";
import { McpTokenCeilingSchema } from "../../../contracts/mcp-access.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
import type { CreateSession, SubmitInput } from "../../../contracts/ws-rpc.js";
import { connectedOpenCodeProviders } from "../../../handlers/model.js";
import type {
	ThreadReadInput,
	ThreadReadResult,
} from "../../../provider/conduit-tools.js";
import type {
	ProviderInfo,
	SessionInfo,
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
import { getPermissionMode } from "../../project-services/Services/session-overrides-state.js";
import { AccountDirectory } from "./account-directory.js";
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

/** What a session waits on: a person's approval or answer, its Run, or nothing. */
export type SessionState =
	| "idle"
	| "needs_answer"
	| "needs_approval"
	| "running";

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
	/** Accepted for md2y.6's webhooks, which act on it. */
	readonly notify?: boolean | undefined;
	/** The Caller's key for this launch: a retry with it returns the same ids. */
	readonly clientRequestId: string;
};

/**
 * The browser's own new-session and send commands, run in a Project as /rpc runs
 * them. Launch changes sessions only through these, never a provider adapter.
 */
export class BrowserCommands extends Context.Service<
	BrowserCommands,
	{
		/** CreateSession, with the session's id chosen and its launcher recorded. */
		readonly createSession: (
			request: Rpc.Payload<typeof CreateSession>,
			launch: { readonly sessionId: string; readonly launchedBy: string },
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
		| SessionDirectoryReadError
		| ProjectServicesError
		| Rpc.Error<typeof CreateSession>
		| Rpc.Error<typeof SubmitInput>
	>;
}

export class SessionOrchestration extends Context.Service<
	SessionOrchestration,
	SessionOrchestrationService
>()("SessionOrchestration") {}

const stateOf = ({ activity }: SessionInfo): SessionState =>
	activity?.needsYou === "approval"
		? "needs_approval"
		: activity?.needsYou === "reply"
			? "needs_answer"
			: activity?.foreground === "working"
				? "running"
				: "idle";

/** Who launched, as launchedBy records it and launchedByMe compares it. */
const launcherOf = (caller: Caller) =>
	caller.kind === "token" ? caller.tokenId : caller.sessionId;

/** The originId a launch's browser commands carry, which the rate limiter keys on. */
const originOf = (caller: Caller) => `mcp:${caller.kind}:${launcherOf(caller)}`;

/** A launch's ids, the same for every retry of one Caller's clientRequestId. */
const launchIds = (caller: Caller, clientRequestId: string) => {
	const hex = createHash("sha256")
		.update(`${caller.kind}:${launcherOf(caller)}\0${clientRequestId}`)
		.digest("hex");
	return {
		// createLocalSessionId's shape.
		sessionId: `ses_${hex.slice(0, 32)}`,
		// A UUID's shape, as the browser's input ids have.
		inputId: [
			hex.slice(32, 40),
			hex.slice(40, 44),
			hex.slice(44, 48),
			hex.slice(48, 52),
			hex.slice(52, 64),
		].join("-"),
	};
};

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
					{ sessionId, launchedBy: launcherOf(caller) },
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
								state: stateOf(row),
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
						if (Option.isNone(existing))
							yield* createLaunched(
								caller,
								input,
								ids.sessionId,
								permissionMode,
							);
						const projectSlug = Option.getOrElse(
							existing,
							() => input.projectSlug,
						);
						// input.submit rate-limits before it dedupes, so a retry whose brief is
						// admitted returns here; one that crashed before the send sends it now.
						if (!(yield* commands.admitted(projectSlug, ids.inputId)))
							yield* commands.submitInput(projectSlug, {
								_tag: "input.submit",
								sessionId: ids.sessionId,
								inputId: ids.inputId,
								text: input.brief,
								delivery: "queue",
								originId: originOf(caller),
							});
						return ids;
					});
					return yield* Effect.scoped(
						Effect.flatMap(RcMap.get(launches, ids.sessionId), (lock) =>
							lock.withPermits(1)(launch),
						),
					);
				}),
		});
	}),
);
