import { describe, it } from "@effect/vitest";
import { Context, Effect, Fiber, HashMap, Layer, Option, Ref } from "effect";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/account.js";
import { SCRATCH_PROJECT_SLUG } from "../../../src/lib/contracts/scratch-project.js";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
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
import {
	makeSharedSessionDirectoryLive,
	SessionDirectory,
} from "../../../src/lib/domain/daemon/Services/session-directory.js";
import {
	BrowserCommands,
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
import { SessionEventBusLive } from "../../../src/lib/domain/project-services/Services/session-event-bus.js";
import {
	type OverridesState,
	OverridesStateTag,
	setPermissionMode,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";
import { makeCommitAndSignal } from "../../../src/lib/persistence/effect/commit-and-signal.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import type { ThreadReadInput } from "../../../src/lib/provider/conduit-tools.js";
import { readSessionState } from "../../../src/lib/session/session-state.js";
import type { SessionInfo } from "../../../src/lib/shared-types.js";
import { activeRunEvents } from "../../helpers/ledger-tasks.js";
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
// - Launch (md2y.3): a mode above the Caller's ceiling, or no mode when the
//   ceiling would be exceeded by a default, is accepted (1); a session Caller
//   launches above its own current mode, or its ceiling is read once instead
//   of at the call (3); a read token reaches the browser's commands (4); a
//   retry, or two identical calls racing, creates a second session, sends the
//   brief twice or returns other ids, or two Callers' same clientRequestId
//   share a session, or a retry whose brief is admitted is refused by the
//   send's rate limit, or one whose send failed never sends it (6); a model
//   named by a catalog route is unknown; the launch skips the browser's
//   create and send commands, loses the model's vendor, the New worktree
//   default or the base branch, or does not record who launched it; an unknown
//   Project or model creates anything (16).
// - Wait (md2y.4): a wait after an input reports idle before that input's Run
//   has Ended: while it is queued, admitted but not started, running, or
//   requeued after its Run failed, or from an earlier Run's end; an input the
//   session never admitted is not refused with UnknownInput (7). Wait reports
//   idle while a Hand-back is open, its own or a child session's (8). A
//   permission prompt or an ExitPlanMode reads needs_answer, or an
//   AskUserQuestion loses its questions or tool id (9). A wait outlives its
//   timeout or the 300-second cap, or hangs once the session is deleted
//   instead of failing with UnknownSession (10). A settled session is not
//   answered at once; a change committed between the first read and the
//   subscription is missed; the outcome is not the input's Run's; idle drops
//   the latest Run's outcome; the cursor does not start at the input's
//   message; a read token is refused.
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
const lead: Caller = { kind: "session", sessionId: "ses_1" };
const callers: readonly Caller[] = [reader, driver, lead];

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
							routingOptions: [{ value: "us.composer", label: "US" }],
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
	{ ...row("ses_run", "app", view("working")), launchedBy: "lead" },
	row("ses_ask", "app", view("working", "approval")),
	row("ses_reply", "app", view("idle", "reply")),
	row("ses_docs", "docs"),
];

const opened: string[] = [];
// Each session's project, as the daemon store records it; a launch adds its session.
const directory = new Map([
	["ses_1", "app"],
	["ses_idle", "app"],
	["ses_gone", "app"],
]);
// The project's session modes; ses_1 accepts edits until a test changes it.
const overrides = Ref.makeUnsafe<OverridesState>({
	sessions: new Map([["ses_1", { permissionMode: "acceptEdits" }]]),
	defaultModel: undefined,
	nativeDefaultModels: new Map(),
	defaultAgent: undefined,
	defaultVariant: "",
	defaultPermissionMode: "ask",
	defaultContextWindow: "",
});
type CreateRequest = Parameters<BrowserCommands["Service"]["createSession"]>;
type SubmitRequest = Parameters<BrowserCommands["Service"]["submitInput"]>[1];
const created: CreateRequest[] = [];
const submitted: SubmitRequest[] = [];
// input.submit's rate limit, which it checks before it dedupes an input id.
const limiter = { refuses: false };
// The browser's commands: creating yields before the store records the session,
// so an unserialized race would create twice. A sent input id is admitted.
const commands = BrowserCommands.of({
	createSession: (request, launch) =>
		Effect.gen(function* () {
			created.push([request, launch]);
			yield* Effect.yieldNow;
			directory.set(launch.sessionId, request.projectSlug);
			return { projectSlug: request.projectSlug, sessionId: launch.sessionId };
		}),
	submitInput: (_projectSlug, request) =>
		limiter.refuses
			? Effect.fail(new WsRpcError({ message: "Rate limited." }))
			: Effect.sync(() => {
					submitted.push(request);
					return { ok: true, sessionId: request.sessionId, handedOff: false };
				}),
	admitted: (_projectSlug, inputId) =>
		Effect.sync(() => submitted.some((sent) => sent.inputId === inputId)),
});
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
	SessionEventBusLive,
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
			Effect.sync(() => Option.fromNullishOr(directory.get(sessionId))),
	}),
	Layer.succeed(BrowserCommands)(commands),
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
						Context.add(OverridesStateTag, overrides),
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
const task = {
	projectSlug: "app",
	brief: "Fix the bug",
	provider: "cursor",
	model: "composer",
	clientRequestId: "req",
};
const reset = Effect.sync(() => {
	created.length = 0;
	submitted.length = 0;
	limiter.refuses = false;
});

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
										routingOptions: [{ value: "us.composer", label: "US" }],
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
				const listed = (
					id: string,
					state: string,
					launchedBy: string | null = null,
				) => ({
					id,
					title: `Title ${id}`,
					state,
					provider: "cursor",
					model: "composer",
					launchedBy,
				});
				for (const caller of [reader, driver])
					expect(
						yield* orchestration.listSessions(caller, { projectSlug: "app" }),
					).toEqual([
						listed("ses_idle", "idle"),
						listed("ses_run", "running", "lead"),
						listed("ses_ask", "needs_approval"),
						listed("ses_reply", "needs_answer"),
					]);
				expect(
					yield* orchestration.listSessions(reader, {
						projectSlug: "app",
						state: "needs_approval",
					}),
				).toEqual([listed("ses_ask", "needs_approval")]);
				// The driver token, named lead, launched ses_run; the reader launched none.
				expect(
					yield* orchestration.listSessions(driver, {
						projectSlug: "app",
						launchedByMe: true,
					}),
				).toEqual([listed("ses_run", "running", "lead")]);
				expect(
					yield* orchestration.listSessions(reader, {
						projectSlug: "app",
						launchedByMe: true,
					}),
				).toEqual([]);
			}).pipe(provide),
	);

	it.effect("an unknown or scratch Project fails with UnknownProject", () =>
		Effect.gen(function* () {
			yield* reset;
			const orchestration = yield* SessionOrchestration;
			for (const projectSlug of ["nope", SCRATCH_PROJECT_SLUG]) {
				expect(
					yield* orchestration
						.launch(driver, { ...task, projectSlug })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "UnknownProject", projectSlug });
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

	it.effect(
		"a launch above the Caller's ceiling, by a read token, or of an unknown model is refused before any command",
		() =>
			Effect.gen(function* () {
				yield* reset;
				const orchestration = yield* SessionOrchestration;
				expect(
					yield* orchestration
						.launch(driver, { ...task, permissionMode: "full" })
						.pipe(Effect.flip),
				).toMatchObject({
					_tag: "AboveCeiling",
					permissionMode: "full",
					ceiling: "auto",
				});
				expect(
					yield* orchestration
						.launch(reader, { ...task, permissionMode: "ask" })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "Forbidden" });
				expect(
					yield* orchestration
						.launch(driver, { ...task, model: "o3" })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "UnknownModel", provider: "cursor" });
				expect(created).toEqual([]);
				expect(submitted).toEqual([]);
			}).pipe(provide),
	);

	it.effect(
		"a session Caller launches at most at its own mode, read at each call",
		() =>
			Effect.gen(function* () {
				yield* reset;
				const orchestration = yield* SessionOrchestration;
				const setMode = (mode: "acceptEdits" | "auto") =>
					setPermissionMode("ses_1", mode).pipe(
						Effect.provideService(OverridesStateTag, overrides),
					);
				expect(
					yield* orchestration
						.launch(lead, { ...task, permissionMode: "auto" })
						.pipe(Effect.flip),
				).toMatchObject({
					_tag: "AboveCeiling",
					permissionMode: "auto",
					ceiling: "acceptEdits",
				});
				yield* orchestration.launch(lead, { ...task, clientRequestId: "a" });
				yield* setMode("auto");
				yield* orchestration.launch(lead, {
					...task,
					clientRequestId: "b",
					permissionMode: "auto",
				});
				yield* setMode("acceptEdits");
				expect(
					yield* orchestration
						.launch(lead, {
							...task,
							clientRequestId: "c",
							permissionMode: "auto",
						})
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "AboveCeiling", ceiling: "acceptEdits" });
				expect(created.map(([request]) => request.permissionMode)).toEqual([
					"acceptEdits",
					"auto",
				]);
			}).pipe(provide),
	);

	it.effect(
		"a retried or racing launch creates one session through the browser's commands, sends one brief and returns the same ids",
		() =>
			Effect.gen(function* () {
				yield* reset;
				const orchestration = yield* SessionOrchestration;
				const input = {
					...task,
					clientRequestId: "race",
					baseBranch: "main",
					options: { variant: "high" },
				};
				const [first, raced] = yield* Effect.all(
					[
						orchestration.launch(driver, input),
						orchestration.launch(driver, input),
					],
					{ concurrency: "unbounded" },
				);
				const retried = yield* orchestration.launch(driver, input);
				expect(first.sessionId).toMatch(/^ses_[0-9a-f]{32}$/);
				expect(raced).toEqual(first);
				expect(retried).toEqual(first);
				expect(created).toEqual([
					[
						expect.objectContaining({
							projectSlug: "app",
							instanceId: "cursor",
							accountRef: { _tag: "Id", id: "cursor" },
							permissionMode: "auto",
							model: {
								modelId: "composer",
								providerId: "cursor",
								variant: "high",
							},
							newWorktree: true,
							worktreeBase: "main",
						}),
						{ sessionId: first.sessionId, launchedBy: "lead" },
					],
				]);
				expect(submitted).toEqual([
					expect.objectContaining({
						sessionId: first.sessionId,
						inputId: first.inputId,
						text: "Fix the bug",
						delivery: "queue",
					}),
				]);
				// Another Caller's same request id is a launch of its own.
				const other = yield* orchestration.launch(lead, input);
				expect(other.sessionId).not.toBe(first.sessionId);
				expect(created).toHaveLength(2);
			}).pipe(provide),
	);

	it.effect(
		"a launch whose send failed sends on retry, and a retry the send's rate limit would refuse returns the ids without sending",
		() =>
			Effect.gen(function* () {
				yield* reset;
				const orchestration = yield* SessionOrchestration;
				const input = { ...task, clientRequestId: "limited" };
				limiter.refuses = true;
				expect(
					yield* orchestration.launch(driver, input).pipe(Effect.flip),
				).toMatchObject({ _tag: "WsRpcError" });
				limiter.refuses = false;
				const ids = yield* orchestration.launch(driver, input);
				limiter.refuses = true;
				expect(yield* orchestration.launch(driver, input)).toEqual(ids);
				expect(created).toHaveLength(1);
				expect(submitted).toEqual([
					expect.objectContaining({ inputId: ids.inputId }),
				]);
			}).pipe(provide),
	);

	it.effect("a launch may name any route the catalog lists for a model", () =>
		Effect.gen(function* () {
			yield* reset;
			const orchestration = yield* SessionOrchestration;
			yield* orchestration.launch(driver, {
				...task,
				model: "us.composer",
				clientRequestId: "routed",
			});
			expect(created).toEqual([
				[
					expect.objectContaining({
						model: expect.objectContaining({
							modelId: "us.composer",
							providerId: "cursor",
						}),
					}),
					expect.anything(),
				],
			]);
		}).pipe(provide),
	);
});

describe("Session Orchestration wait", () => {
	const sid = "ses_wait";
	const opens = { count: 0 };
	// The session's Project is the in-memory store each test commits to; the
	// session directory reads it, as the daemon's does.
	const storeProjects = Layer.effect(
		ProjectServices,
		Effect.map(Effect.context<SqlClient.SqlClient>(), (context) =>
			partialFake<ProjectServices["Service"]>({
				open: () =>
					Effect.sync(() => {
						opens.count += 1;
						return context as Context.Context<ProjectParts>;
					}),
			}),
		),
	);
	const provideStore = Effect.provide(
		SessionOrchestrationLive.pipe(
			Layer.provide(
				Layer.mergeAll(storeProjects, makeSharedSessionDirectoryLive),
			),
			Layer.provideMerge(fakes),
			Layer.provideMerge(makePersistenceEffectLayer(":memory:", "app")),
		),
	);
	const created = (sessionId: string, parentId?: string) =>
		canonicalEvent("session.created", sessionId, {
			sessionId,
			title: sessionId,
			provider: "claude",
			...(parentId ? { parentId } : {}),
		});
	// An input's admission, send and Run request, committed one at a time.
	const admitted = (inputId: string) =>
		activeRunEvents(sid, inputId).slice(0, 1);
	const sent = (inputId: string) => activeRunEvents(sid, inputId).slice(1, 2);
	const requested = (inputId: string) => activeRunEvents(sid, inputId).slice(2);
	const ended = (inputId: string) =>
		canonicalEvent(
			"turn.completed",
			sid,
			{ messageId: "" },
			{ provider: "claude", metadata: { runId: `${inputId}-run` } },
		);
	const read = (afterInputId?: string) =>
		Effect.flatMap(SessionOrchestration, (orchestration) =>
			orchestration.wait(reader, {
				sessionId: sid,
				timeoutSeconds: 0,
				...(afterInputId ? { afterInputId } : {}),
			}),
		);
	/** Forks a wait and returns once its first read ran: from then on it is listening. */
	const forkWait = (input: {
		afterInputId?: string;
		timeoutSeconds?: number;
	}) =>
		Effect.gen(function* () {
			const orchestration = yield* SessionOrchestration;
			const before = opens.count;
			const fiber = yield* orchestration
				.wait(reader, { sessionId: sid, ...input })
				.pipe(Effect.forkChild);
			while (opens.count === before && fiber.pollUnsafe() === undefined)
				yield* Effect.yieldNow;
			return fiber;
		});

	it.effect(
		"a wait after an input is running until that input's Run ends, then idle with its outcome, not an earlier Run's",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([created(sid), ...admitted("u1")]);
				expect(yield* read("u1")).toEqual({ state: "running" });
				yield* commit(sent("u1"));
				expect(yield* read("u1")).toEqual({ state: "running" });
				yield* commit(requested("u1"));
				expect(yield* read("u1")).toEqual({ state: "running" });
				yield* commit([
					ended("u1"),
					canonicalEvent("message.created", sid, {
						messageId: "msg_u1",
						role: "user",
						sessionId: sid,
						inputId: "u1",
					}),
				]);
				expect(yield* read("u1")).toEqual({
					state: "idle",
					runOutcome: "completed",
					cursor: "msg_u1",
				});

				// u1's Run has ended; u2's has not, and the wait wakes when it does.
				yield* commit(admitted("u2"));
				expect(yield* read("u2")).toEqual({ state: "running" });
				const waiting = yield* forkWait({ afterInputId: "u2" });
				yield* commit([...sent("u2"), ...requested("u2")]);
				expect(waiting.pollUnsafe()).toBeUndefined();
				yield* commit([
					canonicalEvent(
						"turn.interrupted",
						sid,
						{ messageId: "" },
						{ provider: "claude", metadata: { runId: "u2-run" } },
					),
				]);
				// No message carries u2 yet, so no cursor.
				expect(yield* Fiber.join(waiting)).toEqual({
					state: "idle",
					runOutcome: "interrupted",
				});
				// Without an input, the latest Run's outcome.
				expect(yield* read()).toEqual({
					state: "idle",
					runOutcome: "interrupted",
					cursor: "msg_u1",
				});
			}).pipe(provideStore),
	);

	it.effect(
		"an input the session never admitted fails with UnknownInput, an unknown session with UnknownSession",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					created(sid),
					canonicalEvent("message.created", sid, {
						messageId: "msg_reply",
						role: "assistant",
						sessionId: sid,
					}),
				]);
				// A message id is no input: only the tray or the Ledger admits one.
				for (const inputId of ["never", "msg_reply"])
					expect(yield* read(inputId).pipe(Effect.flip)).toMatchObject({
						_tag: "UnknownInput",
						sessionId: sid,
						inputId,
					});
				// A session deleted after the directory found it reads as gone, never idle.
				expect(yield* readSessionState("ses_none")).toBe("UnknownSession");
				const orchestration = yield* SessionOrchestration;
				expect(
					yield* orchestration
						.wait(reader, { sessionId: "ses_none" })
						.pipe(Effect.flip),
				).toMatchObject({ _tag: "UnknownSession", sessionId: "ses_none" });
			}).pipe(provideStore),
	);

	it.effect(
		"an open Hand-back, its own or a child's, is never idle: a permission prompt or ExitPlanMode needs approval, a question an answer",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([
					created(sid),
					created("ses_child", sid),
					...activeRunEvents(sid, "u1"),
					ended("u1"),
				]);
				const questions = [
					{
						question: "Continue?",
						header: "Runner",
						options: [{ label: "Continue", description: "Continue the turn" }],
						multiSelect: false,
					},
				];
				const waiting = yield* forkWait({});
				expect(yield* Fiber.join(waiting)).toEqual({
					state: "idle",
					runOutcome: "completed",
				});
				yield* commit([
					canonicalEvent("question.asked", "ses_child", {
						id: "toolu_ask",
						sessionId: "ses_child",
						questions,
					}),
				]);
				expect(yield* read("u1")).toEqual({
					state: "needs_answer",
					openQuestions: { toolId: "toolu_ask", questions },
				});
				yield* commit([
					canonicalEvent("permission.asked", sid, {
						id: "toolu_plan",
						sessionId: sid,
						toolName: "ExitPlanMode",
						input: { plan: "Ship it" },
					}),
				]);
				expect(yield* read()).toMatchObject({ state: "needs_approval" });
				yield* commit([
					canonicalEvent("question.resolved", "ses_child", {
						id: "toolu_ask",
						answers: {},
					}),
				]);
				expect(yield* read()).toEqual({ state: "needs_approval" });
				yield* commit([
					canonicalEvent("permission.resolved", sid, {
						id: "toolu_plan",
						decision: "once",
					}),
					canonicalEvent("permission.asked", sid, {
						id: "toolu_bash",
						sessionId: sid,
						toolName: "Bash",
						input: { command: "ls" },
					}),
				]);
				expect(yield* read()).toEqual({ state: "needs_approval" });
			}).pipe(provideStore),
	);

	it.effect(
		"a wait answers running at its timeout, 60 seconds by default and never more than 300",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([created(sid), ...activeRunEvents(sid, "u1")]);
				for (const [timeoutSeconds, seconds] of [
					[undefined, 60],
					[3600, 300],
				] as const) {
					const waiting = yield* forkWait(
						timeoutSeconds === undefined ? {} : { timeoutSeconds },
					);
					yield* TestClock.adjust(`${seconds - 1} seconds`);
					expect(waiting.pollUnsafe()).toBeUndefined();
					yield* TestClock.adjust("1 second");
					expect(yield* Fiber.join(waiting)).toEqual({ state: "running" });
				}
			}).pipe(provideStore),
	);

	it.effect(
		"a wait fails with UnknownSession when the session is deleted while it waits",
		() =>
			Effect.gen(function* () {
				const commit = yield* makeCommitAndSignal;
				yield* commit([created(sid), ...activeRunEvents(sid, "u1")]);
				const waiting = yield* forkWait({});
				yield* commit([
					canonicalEvent("session.deleted", sid, { sessionId: sid }),
				]);
				expect(yield* Fiber.join(waiting).pipe(Effect.flip)).toMatchObject({
					_tag: "UnknownSession",
					sessionId: sid,
				});
			}).pipe(provideStore),
	);
});
