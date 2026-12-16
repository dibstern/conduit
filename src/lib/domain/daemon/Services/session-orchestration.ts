import { Context, Data, Effect, Layer, Option } from "effect";
import type { Account } from "../../../contracts/account.js";
import { McpTokenCeilingSchema } from "../../../contracts/mcp-access.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { SCRATCH_PROJECT_SLUG } from "../../../contracts/scratch-project.js";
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
	/** The token name or session id that launched it; null until launches record it (md2y.3). */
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
					const me =
						caller.kind === "token" ? caller.tokenId : caller.sessionId;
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
								launchedBy: null,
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
		});
	}),
);
