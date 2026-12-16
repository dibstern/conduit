import { describe, it } from "@effect/vitest";
import { Context, Effect, HashMap, Layer, Option, Ref } from "effect";
import { expect } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/account.js";
import { SCRATCH_PROJECT_SLUG } from "../../../src/lib/contracts/scratch-project.js";
import { AccountDirectory } from "../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	ProjectRegistryTag,
	type ProjectState,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProjectParts,
	ProjectServices,
} from "../../../src/lib/domain/daemon/Services/project-services.js";
import { ProviderAdapters } from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import { SessionDirectory } from "../../../src/lib/domain/daemon/Services/session-directory.js";
import {
	type Caller,
	SessionOrchestration,
	SessionOrchestrationLive,
} from "../../../src/lib/domain/daemon/Services/session-orchestration.js";
import { DaemonSessionQueryServiceTag } from "../../../src/lib/domain/project-services/Services/daemon-session-query-service.js";
import {
	LoggerTag,
	OpenCodeModelServiceTag,
	OrchestrationEngineTag,
} from "../../../src/lib/domain/project-services/Services/services.js";
import type { ThreadReadInput } from "../../../src/lib/provider/conduit-tools.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";
import {
	makeMockAccountDirectory,
	makeMockLogger,
} from "../../helpers/mock-factories.js";
import { withDispatchEffect } from "../../helpers/orchestration-engine-test-double.js";
import { partialFake } from "../../helpers/partial-fake.js";

// Failure modes:
// - Projects: a Project that is still registering or failed to start is
//   hidden; the internal scratch Project leaks out; a session Caller is refused.
// - Capabilities: an unknown or scratch Project answers instead of failing
//   with UnknownProject; discovery runs outside the Project's opened services,
//   where it cannot reach the provider; an account is missing, or leaks its
//   env; a model's effort choices are dropped; an OpenCode model loses its
//   vendor's provider id, or an unconnected vendor is listed; one account's
//   failed discovery fails the whole call instead of listing that account with
//   no vendors; permission modes come out of order; the ceiling is not the
//   Caller's.
// - Session list: an unknown or scratch Project lists instead of failing with
//   UnknownProject; another Project's sessions leak in; a waiting session
//   reports the wrong state; the state filter keeps other states; launched-by-me
//   keeps sessions no one recorded this Caller launching.
// - Session read: an unknown session, or one gone from the store, does not
//   fail with UnknownSession; the read does not open the session's Project
//   first, so the reader finds it unavailable; cursor, textOffset or limit is
//   dropped; the reader's page or coded refusal is altered.
// - A read token is refused any of these.
const entry = (
	_tag: "Ready" | "Registering",
	slug: string,
	title: string,
	folders: readonly [string, ...string[]],
	lastUsed: number,
): [string, ProjectState] => [
	slug,
	{ _tag, project: { slug, title, folders, lastUsed } },
];
const registry = Layer.effect(
	ProjectRegistryTag,
	Ref.make(
		HashMap.make(
			entry("Ready", "app", "App", ["/src/app", "/src/lib"], 2),
			entry("Registering", "docs", "Docs", ["/src/docs"], 1),
			entry("Ready", SCRATCH_PROJECT_SLUG, "Scratch", ["/tmp/scratch"], 3),
		),
	),
);
const reader: Caller = {
	kind: "token",
	tokenId: "bot",
	access: "read",
	ceiling: "ask",
};
const driver: Caller = {
	kind: "token",
	tokenId: "lead",
	access: "drive",
	ceiling: "auto",
};
const callers: readonly Caller[] = [
	reader,
	driver,
	{ kind: "session", sessionId: "ses_1" },
];

const accounts = makeMockAccountDirectory([
	{
		driver: "cursor",
		id: AccountIdSchema.make("cursor"),
		name: "Cursor",
		usageEligible: true,
		env: { CURSOR_API_KEY: "secret" },
	},
	{
		driver: "codex",
		id: AccountIdSchema.make("codex"),
		name: "Codex",
		usageEligible: true,
	},
	{
		driver: "opencode",
		id: AccountIdSchema.make("opencode"),
		name: "OpenCode",
		usageEligible: false,
	},
]);
const engine = withDispatchEffect({
	dispatchEffect: (command: { readonly providerId: string }) =>
		command.providerId === "cursor"
			? Effect.succeed({
					models: [
						{
							id: "composer",
							name: "Composer",
							providerId: "",
							variants: { low: {}, high: {} },
						},
					],
				})
			: Effect.fail(new Error("discovery down")),
});
// OpenCode lists every vendor it knows; only the connected ones can run a model.
// A cold server lists nothing unless the call starts it.
const openCode = partialFake<OpenCodeModelServiceTag["Service"]>({
	listProviders: (options) =>
		Effect.succeed(
			options?.startIfStopped !== true
				? { connected: [], defaults: {}, providers: [] }
				: {
						connected: ["openai"],
						defaults: {},
						providers: [
							{
								id: "openai",
								name: "OpenAI",
								models: [
									{ id: "o3", name: "o3" },
									{ id: "gpt-5", name: "GPT-5" },
								],
							},
							{
								id: "anthropic",
								name: "Anthropic",
								models: [{ id: "claude-fable-5", name: "Claude Fable 5" }],
							},
						],
					},
		),
});

const row = (
	id: string,
	projectSlug: string,
	activity?: SessionInfo["activity"],
): SessionInfo => ({
	id,
	accountId: "cursor",
	title: `Title ${id}`,
	status: "idle",
	projectSlug,
	model: { model: "composer", provider: "cursor" },
	...(activity ? { activity } : {}),
});
const view = (
	foreground: "idle" | "working",
	needsYou?: "approval" | "reply",
): SessionInfo["activity"] => ({
	foreground,
	background: "none",
	label: "idle",
	...(needsYou ? { needsYou } : {}),
});
const rows = [
	row("ses_idle", "app"),
	row("ses_run", "app", view("working")),
	row("ses_ask", "app", view("working", "approval")),
	row("ses_reply", "app", view("idle", "reply")),
	row("ses_docs", "docs"),
];

const opened: string[] = [];
const reads: { sessionId: string; input: ThreadReadInput }[] = [];
const page = {
	items: [
		{
			id: "m1",
			role: "user",
			text: "hi",
			textOffset: 0,
			interrupted: false,
		},
	],
	nextCursor: "c2",
};
const fakes = Layer.mergeAll(
	registry,
	Layer.succeed(AccountDirectory)(accounts),
	Layer.succeed(DaemonSessionQueryServiceTag)(
		partialFake<DaemonSessionQueryServiceTag["Service"]>({
			list: ({ scope, roots }) =>
				Effect.succeed({
					sessions: roots
						? rows.filter(({ projectSlug }) => projectSlug === scope)
						: [],
					availability: [],
					hasMore: false,
					nextCursor: null,
				}),
		}),
	),
	Layer.succeed(SessionDirectory)({
		projectOf: (sessionId) =>
			Effect.succeed(
				sessionId === "ses_missing" ? Option.none() : Option.some("app"),
			),
	}),
	Layer.succeed(ProjectServices)(
		partialFake<ProjectServices["Service"]>({
			// Catalog discovery reaches the engine only through the Project.
			open: (slug) =>
				Effect.sync(() => {
					opened.push(slug);
					return Context.make(OrchestrationEngineTag, engine).pipe(
						Context.add(AccountDirectory, accounts),
						Context.add(LoggerTag, makeMockLogger()),
						Context.add(OpenCodeModelServiceTag, openCode),
					) as Context.Context<ProjectParts>;
				}),
		}),
	),
	Layer.succeed(ProviderAdapters)(
		partialFake<ProviderAdapters["Service"]>({
			// The real reader answers only for an opened Project.
			readThread: (sessionId, input) =>
				Effect.sync(() => {
					reads.push({ sessionId, input });
					if (!opened.includes("app"))
						return { code: "ServerUnavailable", message: "not open" };
					if (sessionId === "ses_gone")
						return { code: "SessionGone", message: "gone" };
					if (input.cursor === "bad")
						return { code: "BadCursor", message: "bad cursor" };
					return page;
				}),
		}),
	),
);
const provide = Effect.provide(
	SessionOrchestrationLive.pipe(Layer.provide(fakes)),
);

describe("Session Orchestration", () => {
	it.effect("lists every Project's slug, name and folders", () =>
		Effect.gen(function* () {
			const orchestration = yield* SessionOrchestration;
			for (const caller of callers) {
				expect(yield* orchestration.listProjects(caller)).toEqual([
					{ slug: "app", name: "App", folders: ["/src/app", "/src/lib"] },
					{ slug: "docs", name: "Docs", folders: ["/src/docs"] },
				]);
			}
		}).pipe(provide),
	);

	it.effect(
		"capabilities list each account's models by connected vendor with their effort choices in the opened Project, the modes and the Caller's ceiling",
		() =>
			Effect.gen(function* () {
				opened.length = 0;
				const orchestration = yield* SessionOrchestration;
				const providers = [
					{
						id: "cursor",
						driver: "cursor",
						name: "Cursor",
						isDefault: true,
						vendors: [
							{
								id: "cursor",
								name: "Cursor",
								configured: true,
								models: [
									{
										id: "composer",
										name: "Composer",
										provider: "cursor",
										variants: ["low", "high"],
									},
								],
							},
						],
					},
					{
						id: "codex",
						driver: "codex",
						name: "Codex",
						isDefault: true,
						vendors: [],
					},
					{
						id: "opencode",
						driver: "opencode",
						name: "OpenCode",
						isDefault: true,
						vendors: [
							{
								id: "openai",
								name: "OpenAI",
								configured: true,
								models: [
									{ id: "gpt-5", name: "GPT-5", provider: "openai" },
									{ id: "o3", name: "o3", provider: "openai" },
								],
							},
						],
					},
				];
				const permissionModes = ["ask", "acceptEdits", "auto", "full"];
				const scope = { projectSlug: "app" };
				expect(yield* orchestration.capabilities(reader, scope)).toEqual({
					providers,
					permissionModes,
					ceiling: "ask",
				});
				expect(yield* orchestration.capabilities(driver, scope)).toEqual({
					providers,
					permissionModes,
					ceiling: "auto",
				});
				expect(opened).toEqual(["app", "app"]);
			}).pipe(provide),
	);

	it.effect(
		"lists a Project's sessions with their wait state, for read and drive tokens",
		() =>
			Effect.gen(function* () {
				const orchestration = yield* SessionOrchestration;
				const listed = (id: string, state: string) => ({
					id,
					title: `Title ${id}`,
					state,
					provider: "cursor",
					model: "composer",
					launchedBy: null,
				});
				for (const caller of [reader, driver])
					expect(
						yield* orchestration.listSessions(caller, { projectSlug: "app" }),
					).toEqual([
						listed("ses_idle", "idle"),
						listed("ses_run", "running"),
						listed("ses_ask", "needs_approval"),
						listed("ses_reply", "needs_answer"),
					]);
				expect(
					yield* orchestration.listSessions(reader, {
						projectSlug: "app",
						state: "needs_approval",
					}),
				).toEqual([listed("ses_ask", "needs_approval")]);
				// No session records who launched it yet (md2y.3), so none is the Caller's.
				expect(
					yield* orchestration.listSessions(driver, {
						projectSlug: "app",
						launchedByMe: true,
					}),
				).toEqual([]);
			}).pipe(provide),
	);

	it.effect("an unknown or scratch Project fails with UnknownProject", () =>
		Effect.gen(function* () {
			const orchestration = yield* SessionOrchestration;
			for (const projectSlug of ["nope", SCRATCH_PROJECT_SLUG]) {
				expect(
					yield* orchestration
						.listSessions(reader, { projectSlug })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "UnknownProject", projectSlug });
				expect(
					yield* orchestration
						.capabilities(reader, { projectSlug })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "UnknownProject", projectSlug });
			}
		}).pipe(provide),
	);

	it.effect(
		"reads any session's page through its opened Project, passing cursor, offset and limit",
		() =>
			Effect.gen(function* () {
				opened.length = 0;
				reads.length = 0;
				const orchestration = yield* SessionOrchestration;
				const input = { cursor: "c1", textOffset: 5, limit: 2 };
				for (const caller of [reader, driver])
					expect(
						yield* orchestration.readSession(caller, {
							sessionId: "ses_idle",
							...input,
						}),
					).toEqual(page);
				expect(opened).toEqual(["app", "app"]);
				expect(reads).toEqual([
					{ sessionId: "ses_idle", input },
					{ sessionId: "ses_idle", input },
				]);
				expect(
					yield* orchestration.readSession(reader, {
						sessionId: "ses_idle",
						cursor: "bad",
					}),
				).toEqual({ code: "BadCursor", message: "bad cursor" });
			}).pipe(provide),
	);

	it.effect(
		"an unknown session, or one gone from the store, fails with UnknownSession",
		() =>
			Effect.gen(function* () {
				const orchestration = yield* SessionOrchestration;
				for (const sessionId of ["ses_missing", "ses_gone"])
					expect(
						yield* orchestration
							.readSession(reader, { sessionId })
							.pipe(Effect.flip),
					).toMatchObject({ _tag: "UnknownSession", sessionId });
			}).pipe(provide),
	);
});
