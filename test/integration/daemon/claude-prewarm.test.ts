import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it as effectIt } from "@effect/vitest";
import Database from "better-sqlite3";
import { Effect, Result as Either, Layer } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	defaultDaemonConfig,
	loadDaemonConfigResult,
} from "../../../src/lib/daemon/config-persistence.js";
import {
	DraftPreWarmLive,
	DraftPreWarmTag,
	draftLaunchKey,
} from "../../../src/lib/domain/project-services/Services/draft-prewarm.js";
import { LoggerTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { createLogger } from "../../../src/lib/logger.js";
import { ProviderRegistryLive } from "../../../src/lib/provider/provider-registry.js";
import type { PreWarmSessionInput } from "../../../src/lib/provider/types.js";
import type { HistoryMessage } from "../../../src/lib/shared-types.js";
import type { ProcessMark } from "../../helpers/fake-claude-process-sdk.js";
import {
	type ProcessBrowser,
	ProcessHarness,
	responseChunks,
} from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { RUN_STATUS_OF_SESSION } from "../../helpers/run-status.js";

// Failure cases: duplicate warm requests, premature readiness, a synthetic
// prompt, lost first-send/approval events, initialization failure, a send racing
// initialization, lifecycle changes during shell capture or discovery, stale
// launch options, cancellation poisoning another session's shared catalog,
// named-instance config routing, and an unused query surviving shutdown.
function durableCounts(harness: ProcessHarness, sessionId: string) {
	const db = new Database(harness.daemonStorePath(), {
		readonly: true,
	});
	try {
		return {
			status: db.prepare(RUN_STATUS_OF_SESSION).get(sessionId) as
				| { status: string }
				| undefined,
			events: db
				.prepare(
					"SELECT type, COUNT(*) AS count FROM events WHERE session_id = ? GROUP BY type ORDER BY type",
				)
				.all(sessionId) as Array<{ type: string; count: number }>,
			commands: db
				.prepare(
					"SELECT status, COUNT(*) AS count FROM provider_command_outbox WHERE session_id = ? AND effect_type = 'send_turn' GROUP BY status",
				)
				.all(sessionId) as Array<{ status: string; count: number }>,
			models: db
				.prepare(
					"SELECT requested_model, expected_model, actual_model FROM turns WHERE session_id = ? ORDER BY requested_at",
				)
				.all(sessionId) as Array<{
				requested_model: string | null;
				expected_model: string | null;
				actual_model: string | null;
			}>,
		};
	} finally {
		db.close();
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function sdkProof(harness: ProcessHarness): ProcessMark[] {
	return readAppendedText(join(harness.root, "sdk-proof.ndjson"))
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as ProcessMark);
}

// Seed the legacy discovery path only while the isolated daemon is stopped.
function seedSessionWithoutPick(harness: ProcessHarness, sessionId: string) {
	const db = new Database(harness.daemonStorePath());
	try {
		db.prepare(
			"UPDATE sessions SET model_id = NULL, model_provider = NULL, variant = NULL, context_window = NULL WHERE id = ?",
		).run(sessionId);
	} finally {
		db.close();
	}
}

describe("Claude session pre-warm through daemon RPC", () => {
	const harnesses: ProcessHarness[] = [];
	const evidence: unknown[] = [];
	const captures: Array<{
		markerPath: string;
		pids: number[];
		noQueryBeforeRelease: boolean;
		released: boolean;
		lifecycleAction?: "delete" | "cancel";
		warmOutcome?: "ready" | "cancelled";
		noRunnerAfterRelease?: boolean;
		probeWorkspace?: string;
		sessionDeletedBeforeRelease?: boolean;
		sessionCancelledBeforeRelease?: boolean;
		catalogJoinedBeforeLifecycle?: boolean;
		catalogProviderIds?: string[];
		catalogActiveModel?: string;
		firstQueryModel?: string;
		persistedModels?: ReturnType<typeof durableCounts>["models"];
		sharedProbeAttempts?: number;
	}> = [];
	afterEach(async ({ task }) => {
		const cleanup: Array<{ pid: number; alive: boolean }> = [];
		const sdk: Array<
			{ root: string; marks: ProcessMark[] } | { root: string; error: string }
		> = [];
		try {
			for (const harness of harnesses) {
				try {
					if (existsSync(join(harness.root, "sdk-proof.ndjson")))
						sdk.push({ root: harness.root, marks: sdkProof(harness) });
				} catch (cause) {
					sdk.push({ root: harness.root, error: String(cause) });
				}
				await harness.dispose();
				const pids = new Set([
					...harness.generations.map((generation) => generation.pid),
					...captures.flatMap((capture) => capture.pids),
					...harness.marks.flatMap((mark) =>
						mark.kind === "runner-started" ? [mark.pid] : [],
					),
				]);
				try {
					await vi.waitFor(() => expect([...pids].some(alive)).toBe(false), {
						timeout: 5000,
					});
				} finally {
					cleanup.push(...[...pids].map((pid) => ({ pid, alive: alive(pid) })));
				}
				expect(existsSync(harness.root)).toBe(false);
			}
		} finally {
			evidence.push({
				name: task.name,
				assertionErrors:
					task.result?.errors?.map((error) => error.message) ?? [],
				harnesses: harnesses.map((harness) => harness.proof()),
				cleanup,
				sdk,
				captures: [...captures],
				allChildrenTerminated: cleanup.every((child) => !child.alive),
			});
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				process.env["CONDUIT_PREWARM_E2E_EVIDENCE"] ??
					"test-results/85kb-14-harness.json",
				JSON.stringify({ tests: evidence }, null, 2),
			);
			harnesses.length = 0;
			captures.length = 0;
		}
	});

	async function start(
		options: Parameters<typeof ProcessHarness.start>[0] = {},
	) {
		const harness = await ProcessHarness.start({
			// Source boot has dedicated coverage; prewarm exercises the built runners.
			dist:
				process.env["CONDUIT_PREWARM_E2E_DIST"] ??
				process.env["CONDUIT_TEST_DIST"] ??
				"dist",
			...options,
		});
		harnesses.push(harness);
		return { harness, browser: await harness.connect() };
	}

	// Draft failure cases: a different reserved ID, duplicate SDK initialization,
	// a runner bound to the wrong session, changed model adoption, expired or
	// replaced runners surviving, and directory hints warming the wrong scope.
	it("draft pre-warm reserves the created session and its first send adopts the initialized runner", async () => {
		const { harness, browser } = await start({
			queryInitializationDelayMs: 80,
			shellEnvProof: true,
			capabilityModels: [
				{
					id: "sonnet",
					name: "Draft Sonnet",
					providerId: "claude",
					variants: { high: {} },
					contextWindowOptions: [
						{ value: "200k", label: "200K" },
						{ value: "1m", label: "1M" },
					],
				},
			],
		});
		const draftId = randomUUID();
		const pick = {
			variant: "high",
			contextWindow: "1m",
			permissionMode: "full" as const,
		};
		await browser.preWarmDraft(draftId, pick);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		const query = harness.marks.find((mark) => mark.kind === "query");
		if (runner?.kind !== "runner-started" || query?.kind !== "query")
			throw new Error("Missing draft warm runner/query");
		expect(query.env["CONDUIT_ENV_PROOF"]).toBe("server-cache");
		expect(query.env["PATH"]).toMatch(/^\/tmp\/conduit-cached-env-bin:/);
		expect(query.env["ANTHROPIC_API_KEY"]).toBeUndefined();
		expect(query.env["ANTHROPIC_MODEL"]).toBeUndefined();
		expect(durableCounts(harness, runner.sessionId).status).toBeUndefined();
		expect(
			harness.marks.filter((mark) => mark.kind === "enqueue"),
		).toHaveLength(0);
		await browser.preWarmDraft(draftId, pick);
		const sessionId = await browser.createSession(
			"Adopt draft warm",
			undefined,
			"claude",
			{ draftId, ...pick },
		);
		expect(sessionId).toBe(runner.sessionId);
		expect(query.runnerSessionId).toBe(sessionId);
		const turn = await browser.send(sessionId, "draft-prewarmed-first-send");
		expect(turn.done["status"]).toBe("idle");
		expect(turn.chunks.join("")).toBe(
			responseChunks("draft-prewarmed-first-send").join(""),
		);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
		expect(harness.marks.filter((mark) => mark.kind === "enqueue")).toEqual([
			expect.objectContaining({ queryId: query.queryId, promptIndex: 1 }),
		]);
		// The sent draft refuses a second create, even after the pre-warm
		// reservation has been consumed.
		await expect(
			browser.createSession("Consumed draft token", undefined, "claude", {
				draftId,
				...pick,
			}),
		).rejects.toMatchObject({ _tag: "DraftAlreadySent", draftId });
		const fresh = await browser.createSession(
			"New draft token",
			undefined,
			"claude",
			{ draftId: randomUUID(), ...pick },
		);
		expect(fresh).not.toBe(sessionId);
	});

	it("draft pre-warm with a different create model discards the old runner and sends on a fresh session", async () => {
		const { harness, browser } = await start();
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId, { modelId: "sonnet" });
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing reserved runner");
		const sessionId = await browser.createSession(
			"Changed draft model",
			undefined,
			"claude",
			{ draftId, modelId: "opus" },
		);
		expect(sessionId).not.toBe(runner.sessionId);
		await vi.waitFor(() => expect(alive(runner.pid)).toBe(false), {
			timeout: 5000,
		});
		expect(existsSync(runner.socketPath)).toBe(false);
		const turn = await browser.send(sessionId, "draft-changed-model-send");
		expect(turn.done["status"]).toBe("idle");
		expect(turn.chunks.join("")).toBe(
			responseChunks("draft-changed-model-send").join(""),
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(2);
	});

	it("draft pre-warm adopts the project's inherited agent", async () => {
		const { harness, browser } = await start();
		await Effect.runPromise(
			browser.rpc.SetAgent({ slug: "process-test", agent: "Explore" }),
		);
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing inherited-agent draft runner");
		const sessionId = await browser.createSession(
			"Inherited project agent draft",
			undefined,
			"claude",
			{ draftId },
		);
		expect(sessionId).toBe(runner.sessionId);
		const turn = await browser.send(sessionId, "draft-inherited-agent-send");
		expect(turn.done["status"]).toBe("idle");
		expect(turn.chunks.join("")).toBe(
			responseChunks("draft-inherited-agent-send").join(""),
		);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
	});

	it("draft pre-warm expiry stops its runner and an expired token creates a fresh session", async () => {
		// The TTL clock starts at reservation, so it must outlast a loaded runner startup.
		const { harness, browser } = await start({ draftPreWarmTtlMs: 5000 });
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing expiring draft runner");
		await vi.waitFor(() => expect(alive(runner.pid)).toBe(false), {
			timeout: 8000,
		});
		expect(existsSync(runner.socketPath)).toBe(false);
		const sessionId = await browser.createSession(
			"Expired draft warm",
			undefined,
			"claude",
			{ draftId },
		);
		expect(sessionId).not.toBe(runner.sessionId);
	});

	// Failure cases: the original timer survives refresh, refresh starts another
	// warm, or adoption loses the reserved session after the original deadline.
	effectIt.effect(
		"draft pre-warm refresh extends expiry without starting another query or runner",
		() =>
			Effect.gen(function* () {
				vi.stubEnv("CONDUIT_TEST_DRAFT_PREWARM_TTL_MS", "6000");
				yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
				const wallClock = vi.spyOn(Date, "now").mockReturnValue(0);
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => wallClock.mockRestore()),
				);
				const warmed: PreWarmSessionInput[] = [];
				const ended: string[] = [];
				const input = {
					workspaceRoot: "/project",
					extraFolders: [],
					providerState: {},
				};
				yield* Effect.gen(function* () {
					const drafts = yield* DraftPreWarmTag;
					yield* drafts.warm(
						"origin",
						"draft",
						"project",
						Effect.succeed(input),
					);
					wallClock.mockReturnValue(1000);
					yield* TestClock.adjust(1000);
					yield* drafts.warm(
						"origin",
						"draft",
						"project",
						Effect.succeed(input),
					);
					wallClock.mockReturnValue(6500);
					yield* TestClock.adjust(5500);
					expect(ended).toEqual([]);
					expect(warmed).toHaveLength(1);
					expect(
						yield* drafts.take("origin", "draft", draftLaunchKey(input)),
					).toBe(warmed[0]?.sessionId);
				}).pipe(
					Effect.provide(
						DraftPreWarmLive.pipe(
							Layer.provide(
								Layer.mergeAll(
									ProviderRegistryLive([
										{
											providerId: "claude",
											discoverEffect: () =>
												Effect.die("Pre-warm must not discover"),
											generateTextEffect: () =>
												Effect.die("Pre-warm must not generate text"),
											sendTurnEffect: () =>
												Effect.die("Pre-warm must not send"),
											preWarmSessionEffect: (request) =>
												Effect.sync(() => {
													warmed.push(request);
												}),
											interruptTurnEffect: () => Effect.void,
											resolvePermissionEffect: () => Effect.void,
											resolveQuestionEffect: () => Effect.void,
											endSessionEffect: (sessionId) =>
												Effect.sync(() => {
													ended.push(sessionId);
												}),
											shutdownEffect: () => Effect.void,
										},
									]),
									Layer.succeed(LoggerTag, createLogger("draft-prewarm-test")),
								),
							),
						),
					),
				);
			}),
	);

	it("draft pre-warm evicts the least recently refreshed reservation when a ninth origin warms", async () => {
		const { harness, browser } = await start();
		const origins: Array<{ client: typeof browser; draftId: string }> = [];
		for (let index = 0; index < 8; index++) {
			const client = await harness.connect();
			const draftId = randomUUID();
			await client.preWarmDraft(draftId);
			origins.push({ client, draftId });
		}
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(8),
			{ timeout: 5000 },
		);
		const initial = harness.marks.filter(
			(mark) => mark.kind === "runner-started",
		);
		expect(initial).toHaveLength(8);
		const first = origins[0];
		if (!first) throw new Error("Missing first draft origin");
		await first.client.preWarmDraft(first.draftId);
		await browser.preWarmDraft(randomUUID());
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(9),
			{ timeout: 5000 },
		);
		const evicted = initial[1];
		if (!evicted) throw new Error("Missing least recently refreshed runner");
		await vi.waitFor(() => expect(alive(evicted.pid)).toBe(false), {
			timeout: 5000,
		});
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(9);
		expect(initial.filter((runner) => alive(runner.pid))).toHaveLength(7);
		expect(initial[0] && alive(initial[0].pid)).toBe(true);
	}, 60_000);

	it("draft pre-warm for an existing Claude worktree adopts the same launch folders on the first turn", async () => {
		const harness = ProcessHarness.create({
			dist:
				process.env["CONDUIT_PREWARM_E2E_DIST"] ??
				process.env["CONDUIT_TEST_DIST"] ??
				"dist",
		});
		harnesses.push(harness);
		const gitEnv = { ...process.env };
		for (const name of [
			"GIT_DIR",
			"GIT_INDEX_FILE",
			"GIT_WORK_TREE",
			"GIT_COMMON_DIR",
		])
			delete gitEnv[name];
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", harness.projectDir, ...args], {
				env: gitEnv,
				stdio: ["ignore", "pipe", "pipe"],
			});
		git("init", "-b", "main");
		git(
			"-c",
			"user.name=Draft pre-warm test",
			"-c",
			"user.email=draft@example.test",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--allow-empty",
			"-m",
			"Initial commit",
		);
		const worktreePath = join(harness.root, "draft-worktree");
		git("worktree", "add", "-b", "draft-worktree", worktreePath);
		await harness.restart();
		const browser = await harness.connect();
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId, { worktreePath });
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		const query = harness.marks.find((mark) => mark.kind === "query");
		if (runner?.kind !== "runner-started" || query?.kind !== "query")
			throw new Error("Missing worktree draft warm");
		expect(JSON.parse(query.optionsJson)).toMatchObject({ cwd: worktreePath });
		const sessionId = await browser.createSession(
			"Existing worktree draft",
			undefined,
			"claude",
			{ draftId, worktreePath },
		);
		expect(sessionId).toBe(runner.sessionId);
		const turn = await browser.send(sessionId, "draft-existing-worktree-send");
		expect(turn.done["status"]).toBe("idle");
		expect(turn.chunks.join("")).toBe(
			responseChunks("draft-existing-worktree-send").join(""),
		);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
	});

	it("draft pre-warm for a second token from the same origin stops the previous runner", async () => {
		const { harness, browser } = await start();
		const firstDraft = randomUUID();
		await browser.preWarmDraft(firstDraft);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const first = harness.marks.find((mark) => mark.kind === "runner-started");
		if (first?.kind !== "runner-started")
			throw new Error("Missing first draft runner");
		const secondDraft = randomUUID();
		await browser.preWarmDraft(secondDraft);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(2),
			{ timeout: 5000 },
		);
		await vi.waitFor(() => expect(alive(first.pid)).toBe(false), {
			timeout: 5000,
		});
		const second = harness.marks.filter(
			(mark) => mark.kind === "runner-started",
		)[1];
		if (second?.kind !== "runner-started")
			throw new Error("Missing replacement draft runner");
		expect(second.sessionId).not.toBe(first.sessionId);
		const sessionId = await browser.createSession(
			"Latest draft",
			undefined,
			"claude",
			{ draftId: secondDraft },
		);
		expect(sessionId).toBe(second.sessionId);
	});

	it("draft pre-warm tokens cannot consume another origin's reservation", async () => {
		const { harness, browser } = await start();
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing origin-owned draft runner");
		const other = await harness.connect();
		const otherId = await other.createSession(
			"Other origin",
			undefined,
			"claude",
			{ draftId },
		);
		expect(otherId).not.toBe(runner.sessionId);
		expect(alive(runner.pid)).toBe(true);
		// The warm reservation is origin-local, but the sent draft is shared.
		await expect(
			browser.createSession("Owning origin", undefined, "claude", { draftId }),
		).rejects.toMatchObject({ _tag: "DraftAlreadySent", draftId });
		await vi.waitFor(() => {
			expect(alive(runner.pid)).toBe(false);
			expect(existsSync(runner.socketPath)).toBe(false);
		});
		expect(durableCounts(harness, runner.sessionId).status).toBeUndefined();
		expect(durableCounts(harness, otherId).status).toEqual({ status: "idle" });
	});

	describe("Draft pre-warm crash recovery", () => {
		let harness: ProcessHarness;
		let browser: ProcessBrowser;
		let draftId: string;
		let runner: Extract<ProcessMark, { kind: "runner-started" }>;

		beforeEach(async () => {
			({ harness, browser } = await start());
			draftId = randomUUID();
			await browser.preWarmDraft(draftId);
			await vi.waitFor(() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			);
			const started = harness.marks.find(
				(mark) => mark.kind === "runner-started",
			);
			if (started?.kind !== "runner-started")
				throw new Error("Missing unpersisted draft runner");
			runner = started;
		});

		describe("after the daemon recovers", () => {
			// Each cold process phase keeps its existing startup and hook deadlines.
			beforeEach(async () => {
				await harness.kill();
				expect(alive(runner.pid)).toBe(true);
				await harness.restart();
			});

			it("draft pre-warm orphan runner is terminated when the daemon recovers after a crash", async () => {
				await vi.waitFor(() => expect(alive(runner.pid)).toBe(false), {
					timeout: 5000,
				});
				expect(existsSync(runner.socketPath)).toBe(false);
				const reconnected = await harness.connect(undefined, browser.originId);
				const sessionId = await reconnected.createSession(
					"After draft recovery",
					undefined,
					"claude",
					{ draftId },
				);
				expect(sessionId).not.toBe(runner.sessionId);
				const turn = await reconnected.send(
					sessionId,
					"draft-after-orphan-recovery",
				);
				expect(turn.done["status"]).toBe("idle");
				expect(turn.chunks.join("")).toBe(
					responseChunks("draft-after-orphan-recovery").join(""),
				);
			});
		});
	});

	it("draft OpenCode pre-warm scopes one path request to an alternate directory and refreshes after process restart", async () => {
		const { harness, browser } = await start({
			managedOpenCode: true,
			opencodeInitiallyIdle: true,
		});
		let releaseBorrow = await browser.borrowDraftModels("managed-test");
		const worktreePath = join(harness.root, "existing-worktree");
		mkdirSync(worktreePath);
		const cursor = harness.opencodeRequests().length;
		const draftId = randomUUID();
		await browser.preWarmDraft(draftId, {}, "managed-test", "opencode");
		expect(
			harness
				.opencodeRequests()
				.slice(cursor)
				.filter(
					(request) =>
						new URL(request.url, "http://stand-in").pathname === "/path",
				),
		).toHaveLength(0);
		await browser.preWarmDraft(
			draftId,
			{ worktreePath },
			"managed-test",
			"opencode",
		);
		await browser.preWarmDraft(
			draftId,
			{ worktreePath },
			"managed-test",
			"opencode",
		);
		const paths = harness
			.opencodeRequests()
			.slice(cursor)
			.filter(
				(request) =>
					new URL(request.url, "http://stand-in").pathname === "/path",
			);
		expect(paths).toHaveLength(1);
		const request = paths[0];
		if (!request) throw new Error("Missing scoped path request");
		expect(request.method).toBe("GET");
		expect(
			new URL(request.url, "http://stand-in").searchParams.get("directory") ??
				request.directory,
		).toBe(worktreePath);
		await releaseBorrow();
		await browser.stopInstance("managed-test");
		releaseBorrow = await browser.borrowDraftModels("managed-test");
		const restartCursor = harness.opencodeRequests().length;
		await browser.preWarmDraft(
			draftId,
			{ worktreePath },
			"managed-test",
			"opencode",
		);
		const restarted = harness
			.opencodeRequests()
			.slice(restartCursor)
			.filter(
				(entry) => new URL(entry.url, "http://stand-in").pathname === "/path",
			);
		expect(restarted).toHaveLength(1);
		expect(
			new URL(restarted[0]?.url ?? "", "http://stand-in").searchParams.get(
				"directory",
			) ?? restarted[0]?.directory,
		).toBe(worktreePath);
		expect(restarted[0]?.pid).not.toBe(request.pid);
		await releaseBorrow();
	});

	it("coalesces concurrent warm requests, waits for readiness, and reuses the query for the first streamed approval turn", async () => {
		const { harness, browser } = await start({
			queryInitializationDelayMs: 400,
			shellEnvProof: true,
		});
		const sessionId = await browser.createSession("Pre-warm query reuse");
		const before = durableCounts(harness, sessionId);
		const cursor = browser.frames.length;
		await Promise.all(
			Array.from({ length: 6 }, () => browser.preWarmSession(sessionId)),
		);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const queries = harness.marks.filter((mark) => mark.kind === "query");
		expect(queries).toHaveLength(1);
		const query = queries[0];
		if (!query) throw new Error("Missing warm query");
		expect(query.env["CONDUIT_ENV_PROOF"]).toBe("server-cache");
		expect(query.env["PATH"]).toMatch(/^\/tmp\/conduit-cached-env-bin:/);
		expect(query.env["ANTHROPIC_API_KEY"]).toBeUndefined();
		expect(query.env["ANTHROPIC_MODEL"]).toBeUndefined();
		expect(query.env["CLAUDE_AGENT_SDK_CLIENT_APP"]).toBe("conduit");
		expect(query.env["ENABLE_CLAUDEAI_MCP_SERVERS"]).toBe("false");
		const ready = harness.marks.find(
			(mark) => mark.kind === "initialization-ready",
		);
		if (ready?.kind !== "initialization-ready")
			throw new Error("Missing SDK initialization barrier");
		expect(ready.queryId).toBe(query.queryId);
		expect(
			Number(BigInt(ready.at) - BigInt(query.at)) / 1e6,
		).toBeGreaterThanOrEqual(390);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
		expect(
			harness.marks.filter((mark) => mark.kind === "enqueue"),
		).toHaveLength(0);
		expect(
			harness.marks.filter((mark) => mark.kind === "system-init"),
		).toHaveLength(0);
		// The warm runner's durable facts: its start (CONTRACT 2.1 row 215), and its connection's
		// one confirmation that nothing it sent is missing (8.3).
		// test-waits-allow polling: the server process commits the confirmation with nothing to await here.
		await vi.waitFor(() =>
			expect(durableCounts(harness, sessionId)).toEqual({
				...before,
				events: [
					{ type: "evidence.process_started", count: 1 },
					{ type: "evidence.tasks_confirmed", count: 1 },
					...before.events,
				],
			}),
		);
		expect(
			browser.frames
				.slice(cursor)
				.some(({ message }) =>
					[
						"transcript_message",
						"permission_pending",
						"question_pending",
					].includes(String(message["type"])),
				),
		).toBe(false);
		const repeated = performance.now();
		await browser.preWarmSession(sessionId);
		expect(performance.now() - repeated).toBeLessThan(200);
		const sendCursor = browser.frames.length;
		const pending = browser.send(sessionId, "approval-prewarmed-first-send");
		const request = await browser.waitFor(
			(message) => message["type"] === "permission_pending",
			sendCursor,
		);
		await browser.answerApproval(request, "allow");
		const result = await pending;
		expect(result.chunks.join("")).toBe(
			responseChunks("approval-prewarmed-first-send").join(""),
		);
		expect(result.done["status"]).toBe("idle");
		await browser.waitFor(
			(message) =>
				message["type"] === "transcript_message" &&
				(message["parts"] as HistoryMessage["parts"])?.some(
					(part) => part.type === "tool" && part.state?.status === "completed",
				) === true &&
				(message["parts"] as HistoryMessage["parts"])?.some(
					(part) =>
						part.type === "tool" &&
						part.state?.output?.text === "harness-approved",
				) === true,
			sendCursor,
		);
		await vi.waitFor(() =>
			expect(harness.marks.filter((mark) => mark.kind === "enqueue")).toEqual([
				expect.objectContaining({ queryId: query.queryId, promptIndex: 1 }),
			]),
		);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
	});

	it("runs a cold first send in the default runner without a warm hint", async () => {
		const { harness, browser } = await start();
		const sessionId = await browser.createSession("Cold default runner");
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			0,
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(0);
		const turn = await browser.send(sessionId, "cold-first-send");
		expect(turn.chunks.join("")).toBe(
			responseChunks("cold-first-send").join(""),
		);
		expect(turn.done["status"]).toBe("idle");
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(1),
		);
		const runners = harness.marks.filter(
			(mark) => mark.kind === "runner-started",
		);
		expect(runners).toHaveLength(1);
		const query = harness.marks.find((mark) => mark.kind === "query");
		expect(query?.kind === "query" && query.pid).toBe(runners[0]?.pid);
		expect(runners[0]?.pid).not.toBe(harness.generations[0]?.pid);
	});

	it("waits for pending shell environment capture before booting and reuses the resolved query", async () => {
		const { harness, browser } = await start({
			shellEnvProof: true,
		});
		const sessionId = await browser.createSession("Pending shell capture");
		const markerPath = join(harness.root, "home/environment-capture-started");
		const releasePath = join(harness.root, "home/environment-capture-release");
		const capture = {
			markerPath,
			pids: [] as number[],
			noQueryBeforeRelease: false,
			released: false,
		};
		captures.push(capture);
		let warm: Promise<{ error?: unknown }> | undefined;
		let ready = false;
		try {
			writeFileSync(
				join(harness.root, "home/.zprofile"),
				[
					'printf "%s\\n" "$$" >> "$HOME/environment-capture-started"',
					'while [ ! -f "$HOME/environment-capture-release" ]; do /bin/sleep 0.01; done',
					"export CONDUIT_ENV_PROOF=resolved-after-warm",
					"export ANTHROPIC_API_KEY=must-remove",
					"export ANTHROPIC_MODEL=must-remove",
					'export PATH="/tmp/conduit-cached-env-bin:$PATH"',
					"",
				].join("\n"),
			);
			await vi.waitFor(() => expect(existsSync(markerPath)).toBe(true), {
				timeout: 3000,
			});
			warm = browser.preWarmSession(sessionId).then(
				() => {
					ready = true;
					return {};
				},
				(error: unknown) => ({ error }),
			);
			// The old path completes runner boot while the capture remains gated.
			// Observe completion/query marks, with a bound below capture's 5s timeout.
			const deadline = Date.now() + 2000;
			while (
				!ready &&
				!harness.marks.some((mark) => mark.kind === "query") &&
				Date.now() < deadline
			)
				await new Promise<void>((done) => setTimeout(done, 10));
			capture.noQueryBeforeRelease = !harness.marks.some(
				(mark) => mark.kind === "query",
			);
			expect(capture.noQueryBeforeRelease).toBe(true);
			expect(ready).toBe(false);
			writeFileSync(releasePath, "release");
			capture.released = true;
			expect((await warm).error).toBeUndefined();
			await vi.waitFor(() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "query"),
				).toHaveLength(1),
			);
			const query = harness.marks.find((mark) => mark.kind === "query");
			if (query?.kind !== "query")
				throw new Error("Missing resolved-environment query");
			expect(query.env["CONDUIT_ENV_PROOF"]).toBe("resolved-after-warm");
			expect(query.env["ANTHROPIC_API_KEY"]).toBeUndefined();
			expect(query.env["ANTHROPIC_MODEL"]).toBeUndefined();
			expect(
				harness.marks.filter((mark) => mark.kind === "enqueue"),
			).toHaveLength(0);
			expect(
				(
					await browser.send(sessionId, "first-send-after-shell-ready")
				).chunks.join(""),
			).toBe(responseChunks("first-send-after-shell-ready").join(""));
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(1);
			expect(
				harness.marks.find((mark) => mark.kind === "enqueue"),
			).toMatchObject({ queryId: query.queryId, promptIndex: 1 });
		} finally {
			writeFileSync(releasePath, "release");
			capture.released = true;
			await warm;
			if (existsSync(markerPath))
				capture.pids = readFileSync(markerPath, "utf8")
					.trim()
					.split("\n")
					.map(Number);
		}
	});

	it.each([
		"delete",
		"cancel",
	] as const)("discards a warm waiting for shell capture when the session receives %s", async (lifecycleAction) => {
		const { harness, browser } = await start({
			shellEnvProof: true,
		});
		const sessionId = await browser.createSession(
			`Shell capture ${lifecycleAction}`,
		);
		const markerPath = join(harness.root, "home/environment-capture-started");
		const releasePath = join(harness.root, "home/environment-capture-release");
		const capture: (typeof captures)[number] = {
			markerPath,
			pids: [],
			noQueryBeforeRelease: false,
			released: false,
			lifecycleAction,
		};
		captures.push(capture);
		let warm: Promise<void> | undefined;
		let warmSettled = false;
		try {
			writeFileSync(
				join(harness.root, "home/.zprofile"),
				[
					'printf "%s\\n" "$$" >> "$HOME/environment-capture-started"',
					'while [ ! -f "$HOME/environment-capture-release" ]; do /bin/sleep 0.01; done',
					"export CONDUIT_ENV_PROOF=resolved-after-cancel",
					"export ANTHROPIC_API_KEY=must-remove",
					"export ANTHROPIC_MODEL=must-remove",
					'export PATH="/tmp/conduit-cached-env-bin:$PATH"',
					"",
				].join("\n"),
			);
			await vi.waitFor(() => expect(existsSync(markerPath)).toBe(true), {
				timeout: 3000,
			});
			capture.pids = readFileSync(markerPath, "utf8")
				.trim()
				.split("\n")
				.map(Number);
			warm = browser.preWarmSession(sessionId).then(
				() => {
					capture.warmOutcome = "ready";
					warmSettled = true;
				},
				(error: unknown) => {
					capture.warmOutcome = "cancelled";
					warmSettled = true;
					expect(String(error)).not.toMatch(/Timed out|timeout/i);
				},
			);
			await new Promise<void>((done) => setTimeout(done, 200));
			capture.noQueryBeforeRelease = !harness.marks.some(
				(mark) => mark.kind === "query",
			);
			expect(capture.noQueryBeforeRelease).toBe(true);
			expect(warmSettled).toBe(false);
			if (lifecycleAction === "delete") await browser.deleteSession(sessionId);
			else
				await Effect.runPromise(
					browser.rpc
						.CancelSession({
							sessionId,
							commandId: randomUUID(),
						})
						.pipe(Effect.timeout("3 seconds")),
				);
			writeFileSync(releasePath, "release");
			capture.released = true;
			await vi.waitFor(
				() => {
					expect(warmSettled).toBe(true);
					expect(capture.pids.some(alive)).toBe(false);
				},
				{ timeout: 3000 },
			);
			await warm;
			capture.noRunnerAfterRelease = !harness.marks.some(
				(mark) => mark.kind === "runner-started" || mark.kind === "query",
			);
			expect(capture.noRunnerAfterRelease).toBe(true);
			expect(
				harness.marks.filter((mark) => mark.kind === "enqueue"),
			).toHaveLength(0);
			const counts = durableCounts(harness, sessionId);
			expect(counts.commands).toEqual([]);
			if (lifecycleAction === "delete") expect(counts.status).toBeUndefined();
			else {
				expect(counts.status).toMatchObject({ status: "idle" });
				expect(
					(
						await browser.send(sessionId, "send-after-capture-cancel")
					).chunks.join(""),
				).toBe(responseChunks("send-after-capture-cancel").join(""));
				expect(
					harness.marks.filter((mark) => mark.kind === "query"),
				).toHaveLength(1);
				const query = harness.marks.find((mark) => mark.kind === "query");
				if (query?.kind !== "query")
					throw new Error("Missing post-cancel query");
				expect(query.env["CONDUIT_ENV_PROOF"]).toBe("resolved-after-cancel");
				expect(query.env["ANTHROPIC_API_KEY"]).toBeUndefined();
				expect(query.env["ANTHROPIC_MODEL"]).toBeUndefined();
			}
		} finally {
			writeFileSync(releasePath, "release");
			capture.released = true;
			await warm;
			if (existsSync(markerPath))
				capture.pids = readFileSync(markerPath, "utf8")
					.trim()
					.split("\n")
					.map(Number);
		}
	});

	describe("Pre-warm provider discovery", () => {
		let harness: ProcessHarness;
		let browser: ProcessBrowser;
		let sessionId: string;

		beforeEach(async () => {
			({ harness, browser } = await start({
				blockCapabilitiesProbe: true,
			}));
			sessionId = await browser.createSession("Lifecycle during discovery");
			// Restore legacy rows offline, outside the discovery cancellation interval.
			await harness.kill();
			seedSessionWithoutPick(harness, sessionId);
		});

		describe("with persisted legacy rows", () => {
			beforeEach(async () => {
				await harness.restart();
				browser = await harness.connect(undefined, browser.originId);
			});

			it.each([
				"delete",
				"cancel",
			] as const)("does not warm a session receiving %s during provider discovery", async (lifecycleAction) => {
				const markerPath = join(harness.root, "capabilities-probe-started");
				const releasePath = join(harness.root, "capabilities-probe-release");
				const capture: (typeof captures)[number] = {
					markerPath,
					pids: [],
					noQueryBeforeRelease: false,
					released: false,
					lifecycleAction,
				};
				captures.push(capture);
				let warm: Promise<{ error?: unknown }> | undefined;
				let warmSettled = false;
				try {
					writeFileSync(
						join(harness.root, "capabilities-probe-armed"),
						"armed",
					);
					warm = browser.preWarmSession(sessionId).then(
						() => {
							capture.warmOutcome = "ready";
							warmSettled = true;
							return {};
						},
						(error: unknown) => {
							capture.warmOutcome = "cancelled";
							warmSettled = true;
							return { error };
						},
					);
					await vi.waitFor(() => expect(existsSync(markerPath)).toBe(true), {
						timeout: 3000,
					});
					capture.probeWorkspace = readFileSync(markerPath, "utf8");
					expect(capture.probeWorkspace).toBe(harness.projectDir);
					expect(existsSync(releasePath)).toBe(false);
					await new Promise<void>((done) => setTimeout(done, 200));
					capture.noQueryBeforeRelease = !harness.marks.some(
						(mark) => mark.kind === "query",
					);
					expect(capture.noQueryBeforeRelease).toBe(true);
					expect(warmSettled).toBe(false);
					if (lifecycleAction === "delete") {
						await browser.deleteSession(sessionId);
						capture.sessionDeletedBeforeRelease =
							durableCounts(harness, sessionId).status === undefined;
						expect(capture.sessionDeletedBeforeRelease).toBe(true);
					} else {
						await Effect.runPromise(
							browser.rpc
								.CancelSession({
									sessionId,
									commandId: randomUUID(),
								})
								.pipe(Effect.timeout("3 seconds")),
						);
						capture.sessionCancelledBeforeRelease =
							durableCounts(harness, sessionId).status?.status === "idle";
						expect(capture.sessionCancelledBeforeRelease).toBe(true);
						await Effect.runPromise(
							browser.rpc
								.SetClaudeSettings({
									projectSlug: "process-test",
									overrides: { disableAllHooks: true },
									originId: browser.originId,
								})
								.pipe(Effect.timeout("3 seconds")),
						);
					}
					expect(existsSync(releasePath)).toBe(false);
					writeFileSync(releasePath, "release");
					capture.released = true;
					const outcome = await warm;
					capture.noRunnerAfterRelease = !harness.marks.some(
						(mark) => mark.kind === "runner-started" || mark.kind === "query",
					);
					expect(capture.noRunnerAfterRelease).toBe(true);
					expect(capture.warmOutcome).toBe("cancelled");
					expect(String(outcome.error)).not.toMatch(/Timed out|timeout/i);
					expect(
						harness.marks.filter((mark) => mark.kind === "enqueue"),
					).toHaveLength(0);
					expect(durableCounts(harness, sessionId).commands).toEqual([]);
					if (lifecycleAction === "cancel") {
						await Effect.runPromise(
							browser.rpc.SwitchModel({
								sessionId,
								originId: browser.originId,
								providerId: "claude",
								modelId: "opus",
							}),
						);
						await Effect.runPromise(
							browser.rpc.SwitchContextWindow({
								sessionId,
								originId: browser.originId,
								contextWindow: "200k",
							}),
						);
						expect(
							(
								await browser.send(sessionId, "send-after-discovery-cancel")
							).chunks.join(""),
						).toBe(responseChunks("send-after-discovery-cancel").join(""));
						expect(
							harness.marks.filter((mark) => mark.kind === "query"),
						).toHaveLength(1);
						const query = harness.marks.find((mark) => mark.kind === "query");
						if (query?.kind !== "query")
							throw new Error("Missing query after discovery cancellation");
						expect(query.options).toMatchObject({
							model: "opus",
							settings: { disableAllHooks: true },
						});
						expect(
							harness.marks.find((mark) => mark.kind === "enqueue"),
						).toMatchObject({ queryId: query.queryId, promptIndex: 1 });
					}
				} finally {
					writeFileSync(releasePath, "release");
					capture.released = true;
					await warm;
				}
			});
		});
	});

	describe("Shared pre-warm catalog", () => {
		let harness: ProcessHarness;
		let browser: ProcessBrowser;
		let warmSessionId: string;
		let sendSessionId: string;

		// Seed legacy rows offline, keeping each cold daemon start outside the race.
		beforeEach(async () => {
			({ harness, browser } = await start({
				blockCapabilitiesProbe: true,
				capabilityModels: [
					{
						id: "claude-opus-4",
						name: "Review Opus default",
						providerId: "claude",
						contextWindowOptions: [{ value: "200k", label: "200K" }],
					},
					{
						id: "sonnet",
						name: "Review Sonnet",
						providerId: "claude",
						contextWindowOptions: [{ value: "200k", label: "200K" }],
					},
				],
			}));
			warmSessionId = await browser.createSession("Shared probe owner");
			sendSessionId = await browser.createSession(
				"Shared probe first send",
				undefined,
				"claude",
				{ modelId: "claude-opus-4" },
			);
			// The legacy warm discovers a model; the send retains its validated stored pick.
			await harness.kill();
			seedSessionWithoutPick(harness, warmSessionId);
		});

		describe("with persisted legacy rows", () => {
			beforeEach(async () => {
				await harness.restart();
				browser = await harness.connect(undefined, browser.originId);
			});

			it.each([
				"delete",
				"cancel",
			] as const)("preserves a shared catalog consumer and subsequent first send when another session's pre-warm receives %s", async (lifecycleAction) => {
				writeFileSync(join(harness.root, "capabilities-probe-armed"), "armed");
				const markerPath = join(harness.root, "capabilities-probe-started");
				const releasePath = join(harness.root, "capabilities-probe-release");
				const ownerPath = join(harness.root, "capabilities-consumer-1.json");
				const joinedPath = join(harness.root, "capabilities-consumer-2.json");
				const capture: (typeof captures)[number] = {
					markerPath,
					pids: [],
					noQueryBeforeRelease: false,
					released: false,
					lifecycleAction,
				};
				captures.push(capture);
				const warm = browser.preWarmSession(warmSessionId).then(
					() => {
						capture.warmOutcome = "ready";
					},
					() => {
						capture.warmOutcome = "cancelled";
					},
				);
				const loadCatalog = () =>
					Effect.runPromise(
						browser.rpc.GetModels({
							sessionId: sendSessionId,
							instanceId: "claude",
						}),
					);
				let pending: ReturnType<typeof loadCatalog> | undefined;
				const catalogCursor = browser.frames.length;
				try {
					await vi.waitFor(() => expect(existsSync(ownerPath)).toBe(true));
					expect(JSON.parse(readFileSync(ownerPath, "utf8"))).toEqual({
						workspaceRoot: harness.projectDir,
						status: "Suspended",
					});
					expect(existsSync(markerPath)).toBe(true);
					expect(existsSync(joinedPath)).toBe(false);
					// Turn dispatch validates the cached catalog; GetModels is the discovery consumer.
					pending = loadCatalog();
					await vi.waitFor(() => expect(existsSync(joinedPath)).toBe(true));
					expect(JSON.parse(readFileSync(joinedPath, "utf8"))).toEqual({
						workspaceRoot: harness.projectDir,
						status: "Suspended",
					});
					capture.catalogJoinedBeforeLifecycle = true;
					expect(
						JSON.parse(
							readFileSync(
								join(harness.root, "capabilities-probe-attempts.json"),
								"utf8",
							),
						),
					).toEqual({ count: 1, workspaceRoot: harness.projectDir });
					capture.noQueryBeforeRelease = !harness.marks.some(
						(mark) => mark.kind === "query",
					);
					expect(capture.noQueryBeforeRelease).toBe(true);
					expect(existsSync(releasePath)).toBe(false);
					if (lifecycleAction === "delete")
						await browser.deleteSession(warmSessionId);
					else
						await Effect.runPromise(
							browser.rpc
								.CancelSession({
									sessionId: warmSessionId,
									commandId: randomUUID(),
								})
								.pipe(Effect.timeout("3 seconds")),
						);
					await warm;
					expect(capture.warmOutcome).toBe("cancelled");
					writeFileSync(releasePath, "release");
					capture.released = true;
					const discoveredCatalog = await pending;
					capture.catalogProviderIds = discoveredCatalog.providers.map(
						(provider) => provider.id,
					);
					if (discoveredCatalog.active)
						capture.catalogActiveModel = discoveredCatalog.active.model;
					expect(discoveredCatalog.active).toEqual({
						model: "claude-opus-4",
						provider: "claude",
					});
					// Claude catalogs are published through project settings, not GetModels.providers.
					const refreshed = await browser.waitFor(
						(message) =>
							message["type"] === "project_setting" &&
							message["_tag"] === "providerModels",
						catalogCursor,
					);
					expect(refreshed["providers"]).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								id: "claude",
								models: expect.arrayContaining([
									expect.objectContaining({
										id: "claude-opus-4",
										name: "Review Opus default",
									}),
								]),
							}),
						]),
					);
					const result = await browser.send(
						sendSessionId,
						"first-send-sharing-warm-catalog",
					);
					expect(result.chunks.join("")).toBe(
						responseChunks("first-send-sharing-warm-catalog").join(""),
					);
					expect(result.done["status"]).toBe("idle");
					await vi.waitFor(() =>
						expect(
							harness.marks.filter((mark) => mark.kind === "query"),
						).toHaveLength(1),
					);
					const query = harness.marks.find((mark) => mark.kind === "query");
					if (query?.kind !== "query")
						throw new Error("Missing first-send query");
					if (query.options.model !== undefined)
						capture.firstQueryModel = query.options.model;
					capture.persistedModels = durableCounts(
						harness,
						sendSessionId,
					).models;
					capture.sharedProbeAttempts = JSON.parse(
						readFileSync(
							join(harness.root, "capabilities-probe-attempts.json"),
							"utf8",
						),
					).count;
					expect(query.options.model).toBe("claude-opus-4");
					expect(capture.sharedProbeAttempts).toBe(1);
					expect(capture.persistedModels).toEqual([
						expect.objectContaining({ requested_model: "claude-opus-4" }),
					]);
					expect(
						harness.marks.filter((mark) => mark.kind === "runner-started"),
					).toHaveLength(1);
					expect(
						harness.marks.filter((mark) => mark.kind === "enqueue"),
					).toEqual([
						expect.objectContaining({ queryId: query.queryId, promptIndex: 1 }),
					]);
					const catalog = await Effect.runPromise(
						browser.rpc.GetModels({
							sessionId: sendSessionId,
							instanceId: "claude",
						}),
					);
					expect(catalog.active).toEqual({
						model: "claude-opus-4",
						provider: "claude",
					});
				} finally {
					writeFileSync(releasePath, "release");
					capture.released = true;
					await warm;
					await pending?.catch(() => undefined);
				}
			});
		});
	});

	it("pre-warms a named Claude instance with its configured directory and reuses that query for the first send", async () => {
		const { harness, browser } = await start({});
		const configDir = join(harness.root, "work-claude");
		mkdirSync(configDir);
		const added = await Effect.runPromise(
			browser.rpc.AddInstance({
				projectSlug: "process-test",
				name: "work-claude",
				driver: "claude",
				managed: false,
				configDir,
			}),
		);
		if (!added.addedInstanceId)
			throw new Error("Missing named Claude instance");
		// AddInstance does not persist foreground daemon config.
		// Seed only the harness's config file so routing resolves the named id.
		writeFileSync(
			join(harness.root, "config/daemon.json"),
			JSON.stringify({
				...(Either.getOrThrowWith(
					loadDaemonConfigResult(join(harness.root, "config")),
					(error) => error,
				) ?? defaultDaemonConfig()),
				port: harness.generations.at(-1)?.port ?? 0,
				instances: added.instances,
			}),
		);
		const sessionId = await browser.createSession(
			"Named instance pre-warm",
			added.addedInstanceId,
		);
		await browser.preWarmSession(sessionId);
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(1),
		);
		const query = harness.marks.find((mark) => mark.kind === "query");
		if (query?.kind !== "query")
			throw new Error("Missing named-instance warm query");
		expect(query.env["CLAUDE_CONFIG_DIR"]).toBe(configDir);
		expect(
			harness.marks.filter((mark) => mark.kind === "runner-started"),
		).toHaveLength(1);
		expect(
			harness.marks.filter((mark) => mark.kind === "enqueue"),
		).toHaveLength(0);
		expect(
			(await browser.send(sessionId, "named-instance-first-send")).chunks.join(
				"",
			),
		).toBe(responseChunks("named-instance-first-send").join(""));
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		expect(harness.marks.filter((mark) => mark.kind === "enqueue")).toEqual([
			expect.objectContaining({ queryId: query.queryId, promptIndex: 1 }),
		]);
		// The account that served, and the driver it is of: the Restart Note's hints read the driver.
		const db = new Database(harness.daemonStorePath(), { readonly: true });
		try {
			expect(
				db
					.prepare(
						"SELECT provider, json_extract(data, '$.driver') AS driver FROM events WHERE session_id = ? AND type = 'evidence.process_started'",
					)
					.all(sessionId),
			).toEqual([{ provider: added.addedInstanceId, driver: "claude" }]);
		} finally {
			db.close();
		}
	});

	it("settles a first send interrupted while initialization is pending and allows the next send", async ({
		signal,
	}) => {
		const { harness, browser } = await start({
			restartProof: true,
			holdRunnerAck: "place-user-message",
		});
		const sessionId = await browser.createSession("Cancel pending pre-warm");
		writeFileSync(join(harness.root, "hold-next-initialization"), "hold once");
		const warm = browser.preWarmSession(sessionId).then(
			() => "ready" as const,
			() => "cancelled" as const,
		);
		await harness.waitForMark((mark) => mark.kind === "query", 0, signal);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		const pending = browser
			.send(sessionId, "cancel-before-initialization")
			.then(
				(response) => ({ response }),
				(error: unknown) => ({ error }),
			);
		await harness.waitForMark(
			(mark) => mark.kind === "runner-command" && mark.type === "send-turn",
			0,
			signal,
		);
		await vi.waitFor(async () =>
			expect(
				(await browser.history(sessionId)).some(
					(message) =>
						message.role === "user" &&
						message.parts?.some(
							(part) =>
								part.type === "text" &&
								part.text === "cancel-before-initialization",
						),
				),
			).toBe(true),
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "initialization-ready"),
		).toHaveLength(0);
		await Effect.runPromise(
			browser.rpc.CancelSession({
				sessionId,
				commandId: randomUUID(),
			}),
		);
		const outcome = await pending;
		if ("response" in outcome) expect(outcome.response.chunks).toEqual([]);
		else expect(String(outcome.error)).not.toMatch(/Timed out|timeout/i);
		expect(await warm).toBe("cancelled");
		await vi.waitFor(
			() => {
				expect(
					harness.marks.filter((mark) => mark.kind === "query-closed"),
				).toHaveLength(1);
				expect(
					harness.marks.filter((mark) => mark.kind === "enqueue"),
				).toHaveLength(0);
				const counts = durableCounts(harness, sessionId);
				expect(counts.status, JSON.stringify(counts)).toMatchObject({
					status: "idle",
				});
				expect(counts.commands).toEqual([{ status: "failed", count: 1 }]);
			},
			{ timeout: 5000 },
		);
		expect(
			(await browser.send(sessionId, "send-after-cancelled-warm")).chunks.join(
				"",
			),
		).toBe(responseChunks("send-after-cancelled-warm").join(""));
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			2,
		);
	});

	it.for([
		0, 1,
	])("preserves a send racing slow initialization with %s initialization failures", async (queryInitializationFailures, {
		signal,
	}) => {
		const { harness, browser } = await start({
			restartProof: true,
			queryInitializationFailures,
		});
		const sessionId = await browser.createSession("Send racing initialization");
		writeFileSync(join(harness.root, "hold-next-initialization"), "hold once");
		const warm = browser.preWarmSession(sessionId).then(
			() => "ready" as const,
			() => "failed" as const,
		);
		await harness.waitForMark((mark) => mark.kind === "query", 0, signal);
		expect(harness.marks.filter((mark) => mark.kind === "query")).toHaveLength(
			1,
		);
		await harness.waitForMark(
			(mark) => mark.kind === "initialization-held",
			0,
			signal,
		);
		expect(
			harness.marks.filter((mark) => mark.kind === "enqueue"),
		).toHaveLength(0);
		expect(
			harness.marks.filter((mark) => mark.kind === "initialization-ready"),
		).toHaveLength(0);
		const send = browser.send(sessionId, "racing-first-send");
		void send.catch(() => undefined);
		await harness.waitForMark(
			(mark) => mark.kind === "runner-command" && mark.type === "send-turn",
			0,
			signal,
		);
		// Release only after the send reaches the runner, regardless of startup time.
		writeFileSync(join(harness.root, "release-held-initialization"), "release");
		const result = await send;
		expect(result.chunks.join("")).toBe(
			responseChunks("racing-first-send").join(""),
		);
		expect(result.done["status"]).toBe("idle");
		expect(await warm).toBe(
			queryInitializationFailures === 0 ? "ready" : "failed",
		);
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(queryInitializationFailures + 1),
		);
		const enqueue = harness.marks.find((mark) => mark.kind === "enqueue");
		if (enqueue?.kind !== "enqueue")
			throw new Error("Missing first-send enqueue");
		expect(
			harness.marks.filter((mark) => mark.kind === "enqueue"),
		).toHaveLength(1);
		const ready = harness.marks.find(
			(mark) =>
				mark.kind === "initialization-ready" &&
				mark.queryId === enqueue.queryId,
		);
		if (ready?.kind !== "initialization-ready")
			throw new Error("Send used an uninitialized query");
		expect(BigInt(enqueue.at) >= BigInt(ready.at)).toBe(true);
		if (queryInitializationFailures > 0) {
			expect(
				harness.marks.filter((mark) => mark.kind === "initialization-failed"),
			).toHaveLength(1);
			expect(
				harness.marks.some(
					(mark) =>
						mark.kind === "query-closed" && mark.queryId !== enqueue.queryId,
				),
			).toBe(true);
		}
	});

	it.each([
		"model",
		"effort",
		"permission",
		"settings",
		"inherited settings",
	] as const)("starts a fresh query when %s changes before the first send", async (changed) => {
		const { harness, browser } = await start({
			capabilityModels: [
				{
					id: "sonnet",
					name: "Sonnet",
					providerId: "claude",
					variants: { high: {} },
					contextWindowOptions: [{ value: "200k", label: "200K" }],
				},
				{
					id: "claude-opus-4",
					name: "Opus",
					providerId: "claude",
					contextWindowOptions: [{ value: "200k", label: "200K" }],
				},
			],
		});
		const sessionId = await browser.createSession(`Changed ${changed}`);
		await browser.preWarmSession(sessionId);
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(1),
		);
		const warmed = harness.marks.find((mark) => mark.kind === "query");
		if (warmed?.kind !== "query") throw new Error("Missing warmed query");
		const payload = {
			projectSlug: "process-test",
			sessionId,
			originId: browser.originId,
		};
		if (changed === "model")
			await Effect.runPromise(
				browser.rpc.SwitchModel({
					...payload,
					providerId: "claude",
					modelId: "claude-opus-4",
				}),
			);
		else if (changed === "effort")
			await Effect.runPromise(
				browser.rpc.SwitchVariant({ ...payload, variant: "high" }),
			);
		else if (changed === "permission")
			await Effect.runPromise(
				browser.rpc.SwitchPermissionMode({ ...payload, mode: "full" }),
			);
		else if (changed === "inherited settings")
			writeFileSync(
				join(harness.root, "claude/settings.json"),
				JSON.stringify({ disableAllHooks: true }),
			);
		else
			await Effect.runPromise(
				browser.rpc.SetClaudeSettings({
					projectSlug: "process-test",
					overrides: { disableAllHooks: true },
					originId: browser.originId,
				}),
			);
		const prompt = `first-send-after-${changed}-change`;
		expect((await browser.send(sessionId, prompt)).chunks.join("")).toBe(
			responseChunks(prompt).join(""),
		);
		await vi.waitFor(() =>
			expect(
				harness.marks.filter((mark) => mark.kind === "query"),
			).toHaveLength(2),
		);
		const fresh = harness.marks.filter((mark) => mark.kind === "query").at(-1);
		if (!fresh) throw new Error("Missing replacement query");
		expect(fresh.queryId).not.toBe(warmed.queryId);
		expect(
			harness.marks.some(
				(mark) =>
					mark.kind === "query-closed" && mark.queryId === warmed.queryId,
			),
		).toBe(true);
		const expected =
			changed === "model"
				? { model: "claude-opus-4" }
				: changed === "effort"
					? { effort: "high" }
					: changed === "permission"
						? { permissionMode: "bypassPermissions" }
						: { settings: { disableAllHooks: true } };
		if (changed !== "inherited settings")
			expect(fresh.options).toMatchObject(expected);
		expect(harness.marks.find((mark) => mark.kind === "enqueue")).toMatchObject(
			{ queryId: fresh.queryId },
		);
	});

	it.each([
		["an unused initialized", "server shutdown", "unused"],
		["a used", "server shutdown", "used"],
		["an unused initialized", "project removal", "unused"],
		["a used", "project removal", "used"],
		["an unused initialized", "SIGTERM", "unused"],
		["a used", "SIGTERM", "used"],
		["an approval-waiting", "server shutdown", "approval"],
		["an approval-waiting", "project removal", "approval"],
		["an approval-waiting", "SIGTERM", "approval"],
	] as const)("closes %s query and runner on %s", async (query, action, state) => {
		const { harness, browser } = await start({ restartProof: true });
		const sessionId = await browser.createSession(`${query} query shutdown`);
		await browser.preWarmSession(sessionId);
		await vi.waitFor(
			() =>
				expect(
					harness.marks.filter((mark) => mark.kind === "initialization-ready"),
				).toHaveLength(1),
			{ timeout: 5000 },
		);
		const runner = harness.marks.find((mark) => mark.kind === "runner-started");
		if (runner?.kind !== "runner-started")
			throw new Error("Missing initialized runner");
		if (state === "approval") {
			const cursor = browser.frames.length;
			await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					originId: browser.originId,
					inputId: randomUUID(),
					delivery: "queue",
					text: "approval-query-shutdown",
				}),
			);
			await browser.waitFor(
				(message) => message["type"] === "permission_pending",
				cursor,
			);
		} else if (state === "used") {
			const prompt = "query-cleanup-after-turn";
			expect((await browser.send(sessionId, prompt)).chunks.join("")).toBe(
				responseChunks(prompt).join(""),
			);
		} else {
			expect(
				harness.marks.filter((mark) => mark.kind === "enqueue"),
			).toHaveLength(0);
		}
		const before = sdkProof(harness);
		const closed = new Set(
			before.flatMap((mark) =>
				mark.kind === "query-closed" ? [mark.queryId] : [],
			),
		);
		expect(
			before.some((mark) => mark.kind === "query" && !closed.has(mark.queryId)),
		).toBe(true);
		if (action === "server shutdown") await browser.shutdown();
		else if (action === "project removal")
			await Effect.runPromise(
				browser.rpc.RemoveProject({ slug: "process-test" }),
			);
		else process.kill(runner.pid, "SIGTERM");
		await vi.waitFor(
			() => {
				expect(alive(runner.pid)).toBe(false);
				expect(existsSync(runner.socketPath)).toBe(false);
				// Shutdown or project removal disconnects IPC. The SDK writes this proof before
				// sending its optional IPC mark, so detached cleanup is still visible.
				const proof = sdkProof(harness);
				const queries = proof
					.filter((mark) => mark.kind === "query")
					.map((mark) => mark.queryId);
				expect(queries.length).toBeGreaterThan(0);
				expect(
					proof.flatMap((mark) =>
						mark.kind === "query-closed" ? [mark.queryId] : [],
					),
				).toEqual(queries);
			},
			{ timeout: 15_000 },
		);
	});
});
