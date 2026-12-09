import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	resetChatState,
	restoreContextFromMessages,
	setMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import {
	applyGetModelsResponse,
	clearDiscoveryState,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import {
	applyTranscriptEnvelope,
	type TranscriptEntry,
} from "../../../src/lib/frontend/stores/transcript.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import { historyToChatMessages } from "../../../src/lib/frontend/utils/history-logic.js";
import { __setProbeOverrideForTesting } from "../../../src/lib/provider/claude/claude-capabilities-probe.js";
import type { SDKMessage } from "../../../src/lib/provider/claude/types.js";
import type { OpenCodeRecording } from "../../e2e/fixtures/recorded/types.js";
import { loadOpenCodeRecording } from "../../e2e/helpers/recorded-loader.js";
import { detailRowsOf } from "../../helpers/detail-rows.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";
import { createMockQuery, makeSuccessResult } from "../../helpers/mock-sdk.js";
import { testMessages } from "../../helpers/test-session-slot.js";

vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

function recording(status = 200): OpenCodeRecording {
	const base = loadOpenCodeRecording("chat-simple");
	return {
		...base,
		interactions: [
			...base.interactions,
			{
				kind: "rest",
				method: "POST",
				path: "/session/ses_compaction/summarize",
				status,
				responseBody: status === 200 ? true : { error: "Compaction failed" },
			},
		],
	};
}

function seedNativeUserTurn(
	daemonProject: DaemonProject,
	sessionId: string,
	modelID: string,
): void {
	daemonProject.mock.setExactResponse(
		"GET",
		`/session/${sessionId}/message`,
		200,
		[
			{
				info: {
					id: "msg_prior_user",
					sessionID: sessionId,
					role: "user",
					time: { created: Date.now() - 1_000 },
					agent: "build",
					model: { providerID: "opencode", modelID },
				},
				parts: [
					{
						id: "prt_prior_user",
						sessionID: sessionId,
						messageID: "msg_prior_user",
						type: "text",
						text: "Earlier prompt",
					},
				],
			},
		],
	);
}

function persistedCompactions(harness: DaemonProject, sessionId: string) {
	return Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const events = yield* sql<{
				event_id: string;
				data: string;
			}>`SELECT event_id, data FROM events
				WHERE session_id = ${sessionId} AND type = 'session.compaction'
				ORDER BY sequence`;
			const parts = yield* sql<{
				id: string;
				text: string;
				status: string | null;
			}>`SELECT p.id, p.text, p.status
				FROM message_parts p JOIN messages m ON m.id = p.message_id
				WHERE m.session_id = ${sessionId} AND p.type = 'compaction'`;
			return { events, parts };
		}).pipe(
			Effect.provide(SqliteClient.layer({ filename: harness.eventsDbPath })),
		),
	);
}

function saveEvidence(name: string, evidence: unknown): void {
	const directory = join(
		process.env["CONDUIT_TEST_ARTIFACT_DIR"] ??
			join(tmpdir(), "conduit-integration-artifacts"),
		"review5-opencode-compaction",
	);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, `${name}.json`),
		JSON.stringify(evidence, null, 2),
	);
}

describe("Integration: OpenCode compaction through the daemon", () => {
	let harness: DaemonProject | undefined;

	beforeEach(() => {
		// Use the built-in fallback catalogue without launching a real Claude query.
		__setProbeOverrideForTesting(async () => ({
			models: [],
			commands: [],
			agents: [],
		}));
		vi.stubGlobal("window", {
			history: { pushState: vi.fn(), replaceState: vi.fn() },
		});
	});

	afterEach(async ({ task }) => {
		try {
			if (harness && task.result?.errors?.length) {
				const events = await Effect.runPromise(
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient;
						return yield* sql`SELECT sequence, type, data, metadata FROM events ORDER BY sequence DESC LIMIT 40`;
					}).pipe(
						Effect.provide(
							SqliteClient.layer({ filename: harness.eventsDbPath }),
						),
					),
				);
				saveEvidence("failure-events", events);
			}
		} finally {
			try {
				await harness?.stop();
			} finally {
				__setProbeOverrideForTesting(undefined);
				harness = undefined;
				resetChatState();
				clearDiscoveryState();
				openSessionForSetup(null);
				vi.unstubAllGlobals();
			}
		}
	});

	it.each([
		{
			name: "global Claude default",
			modelID: "big-pickle",
		},
		{
			name: "different native session model",
			modelID: "mimo-v2-omni-free",
		},
	])("uses the OpenCode model for Compact with $name", async ({
		name,
		modelID,
	}) => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "claude/sonnet",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = String(
			(
				await client.createSession("Compact model", {
					providerId: "opencode",
					model: {
						providerId: "opencode",
						modelId: modelID,
						variant: "",
						contextWindow: "",
					},
				})
			)["id"],
		);
		await client.viewSession(sessionId);
		await client.switchModel(modelID, "opencode", sessionId);
		seedNativeUserTurn(
			daemonProject,
			sessionId,
			modelID === "big-pickle" ? "mimo-v2-omni-free" : "big-pickle",
		);
		await client.sendMessage("/compact");
		await expect
			.poll(
				() =>
					daemonProject.mock.requestBodies.find(
						(request) => request.path === `/session/${sessionId}/summarize`,
					),
				{ timeout: 10_000 },
			)
			.toBeDefined();
		const request = daemonProject.mock.requestBodies.find(
			(candidate) => candidate.path === `/session/${sessionId}/summarize`,
		);
		expect(JSON.parse(request?.body ?? "null")).toEqual({
			providerID: "opencode",
			modelID,
		});
		expect(
			daemonProject.mock.requestBodies.some((candidate) =>
				/\/(?:prompt_async|message)$/.test(candidate.path),
			),
		).toBe(false);
		daemonProject.mock.injectSSEEvents([
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "idle" } },
			},
		]);
		const stored = await client.getModels(sessionId);
		expect(stored.active).toEqual({ provider: "opencode", model: modelID });
		saveEvidence(`model-${name.replaceAll(" ", "-")}`, { request, stored });
	});

	it("rejects Compact without a stored pick even when native history has a model", async () => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "claude/sonnet",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = String(
			(
				await client.createSession("Empty compaction", {
					providerId: "opencode",
					model: {
						providerId: "opencode",
						modelId: "big-pickle",
						variant: "",
						contextWindow: "",
					},
				})
			)["id"],
		);
		await client.viewSession(sessionId);
		seedNativeUserTurn(daemonProject, sessionId, "big-pickle");
		await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				yield* sql`UPDATE sessions SET model_id = NULL, model_provider = NULL,
					variant = NULL, context_window = NULL WHERE id = ${sessionId}`;
			}).pipe(
				Effect.provide(
					SqliteClient.layer({ filename: daemonProject.eventsDbPath }),
				),
			),
		);
		await client.syncInputDraft("/compact");
		const refusal = await client.rpcCall((rpc) =>
			Effect.result(
				rpc["input.submit"]({
					sessionId,
					inputId: randomUUID(),
					originId: client.getClientId(),
					delivery: "queue",
					text: "/compact",
				}),
			),
		);
		expect(refusal).toMatchObject({
			_tag: "Failure",
			failure: {
				_tag: "WsRpcError",
				message: expect.stringContaining("A session model pick is required"),
			},
		});
		// 61b38b1e keeps a pre-admission failure out of history and leaves the Draft.
		const stored = await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient;
				return {
					events: yield* sql<{ type: string }>`SELECT type FROM events
						WHERE session_id = ${sessionId}
							AND type IN ('input.admitted', 'input.sent', 'run.requested', 'turn.error')`,
					runs: yield* sql`SELECT status, started_at FROM provider_runs
						WHERE session_id = ${sessionId}`,
					commands:
						yield* sql`SELECT command_id, status FROM provider_command_outbox
						WHERE session_id = ${sessionId}`,
					draft: yield* sql<{ text: string }>`SELECT text FROM input_drafts
						WHERE draft_key = ${sessionId}`,
				};
			}).pipe(
				Effect.provide(
					SqliteClient.layer({ filename: daemonProject.eventsDbPath }),
				),
			),
		);
		expect(stored).toEqual({
			events: [],
			runs: [],
			commands: [],
			draft: [{ text: "/compact" }],
		});
		expect(
			daemonProject.mock.requestBodies.some((request) =>
				/\/(?:summarize|prompt_async|message)$/.test(request.path),
			),
		).toBe(false);
		saveEvidence("pick-required", { refusal, stored });
	});

	it("keeps Claude context when compact_boundary omits post_tokens", async () => {
		let turns = 0;
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "claude/sonnet",
			claudeSdk: {
				query: () => {
					const messages: SDKMessage[] =
						turns++ === 0
							? []
							: [
									{
										type: "system",
										subtype: "compact_boundary",
										uuid: randomUUID(),
										session_id: "sdk-compaction-regression",
										compact_metadata: {
											trigger: "manual",
											pre_tokens: 170_000,
										},
									},
								];
					messages.push(
						makeSuccessResult({
							uuid: randomUUID(),
							session_id: "sdk-compaction-regression",
							usage: {
								...makeSuccessResult().usage,
								input_tokens: turns === 1 ? 170_000 : 0,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
							},
						}),
					);
					return createMockQuery(messages);
				},
				titleQuery: async function* () {
					yield {
						type: "assistant",
						message: {
							content: [{ type: "text", text: "Compaction regression" }],
						},
					};
				},
				fork: {
					readTranscript: async () => [],
					forkSession: async () => ({ sessionId: randomUUID() }),
				},
			},
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("No Claude session was created");
		await client.rpcCall((rpc) =>
			rpc.SwitchContextWindow({
				sessionId,
				contextWindow: "200k",
			}),
		);
		openSessionForSetup(sessionId, "integration-test");
		applyGetModelsResponse(await client.getModels(sessionId), sessionId);
		const messages = testMessages(sessionId);
		const emptyTranscript: TranscriptEntry = {
			rows: [],
			pending: [],
			pages: new Map(),
			previews: new Map(),
			hwm: null,
			hasMore: false,
			status: { _tag: "cold" },
			project: "integration-test",
			waiting: new Map(),
			partOrder: new Map(),
		};
		await client.sendMessage("Measure current context");
		await client.waitForTurnEnd(sessionId);
		const before = await client.loadMoreHistory(sessionId);
		const beforeTranscript = applyTranscriptEnvelope(emptyTranscript, {
			_tag: "snapshot",
			rows: before.messages.flatMap(detailRowsOf),
			sequence: 1,
		});
		setMessages(messages, historyToChatMessages(beforeTranscript.rows));
		restoreContextFromMessages(messages);
		expect(messages.contextPercent).toBe(85);
		client.clearReceived();
		await client.sendMessage("/compact");
		await client.waitForTranscriptMessage(
			(message) =>
				message.parts?.some((part) => part.type === "compaction") === true,
			sessionId,
		);
		await client.waitForTurnEnd(sessionId);
		const after = await client.loadMoreHistory(sessionId);
		const afterTranscript = applyTranscriptEnvelope(emptyTranscript, {
			_tag: "snapshot",
			rows: after.messages.flatMap(detailRowsOf),
			sequence: 2,
		});
		setMessages(messages, historyToChatMessages(afterTranscript.rows));
		restoreContextFromMessages(messages);
		expect(messages.contextPercent).toBe(85);
		expect(
			daemonProject.mock.requestBodies.some((request) =>
				request.path.endsWith("/summarize"),
			),
		).toBe(false);
		saveEvidence("claude-missing-post-tokens", {
			before,
			after,
			contextPercent: messages.contextPercent,
		});
	});

	it.each([
		"MessageAbortedError",
		"UnknownError",
	])("does not clear context for an unsuccessful live summary (%s)", async (name) => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "opencode/big-pickle",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("No OpenCode session was created");
		seedNativeUserTurn(daemonProject, sessionId, "big-pickle");
		await client.sendMessage("/compact");
		await expect
			.poll(
				() =>
					daemonProject.mock.requestBodies.some((request) =>
						request.path.endsWith("/summarize"),
					),
				{ timeout: 10_000 },
			)
			.toBe(true);
		const info = {
			id: "msg_unsuccessful_summary",
			sessionID: sessionId,
			role: "assistant",
			parentID: "msg_compaction_request",
			modelID: "big-pickle",
			providerID: "opencode",
			mode: "build",
			agent: "build",
			path: { cwd: process.cwd(), root: process.cwd() },
			time: { created: Date.now() - 1_000, completed: Date.now() },
			summary: true,
			error: { name, data: { message: "Summary did not succeed" } },
			cost: 0.01,
			tokens: {
				input: 170_000,
				output: 0,
				reasoning: 0,
				cache: { read: 0, write: 0 },
			},
		};
		daemonProject.mock.injectSSEEvents([
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "busy" } },
			},
			{ type: "message.updated", properties: { info } },
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "idle" } },
			},
		]);
		const message = await client.waitForTranscriptMessage(
			(candidate) =>
				candidate.id === info.id && candidate.time?.completed !== undefined,
			sessionId,
		);
		expect(message.contextTokens).toBeUndefined();
		expect(message.tokens?.["input"]).toBe(170_000);
		const stored = await persistedCompactions(daemonProject, sessionId);
		expect(
			stored.events.some(
				(event) => JSON.parse(event.data).state === "completed",
			),
		).toBe(false);
		saveEvidence(`unsuccessful-live-${name}`, { message, stored });
	});

	it.each([
		"next-first",
		"legacy-first",
		"next-only",
		"legacy-only",
		"summary-only",
	])("summarizes with the current model and delivers one durable notice per compaction (%s)", async (mode) => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "opencode/big-pickle",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("No OpenCode session was created");
		seedNativeUserTurn(daemonProject, sessionId, "big-pickle");
		const requestsBefore = daemonProject.mock.requestBodies.length;
		const evidence = [];

		// Each compaction must use the stored pick, including a later model switch.
		for (const [index, modelID] of [
			"big-pickle",
			"mimo-v2-omni-free",
		].entries()) {
			let finishSummarize = () => {};
			daemonProject.mock.summarizeHold = new Promise<void>((resolve) => {
				finishSummarize = resolve;
			});
			if (index > 0) await client.switchModel(modelID, "opencode", sessionId);
			client.clearReceived();
			const inputId = randomUUID();
			await client.sendMessage(index === 0 ? "  /compact\n" : "/compact", {
				commandId: inputId,
			});
			await expect
				.poll(
					() =>
						daemonProject.mock.requestBodies.filter(
							(request) => request.path === `/session/${sessionId}/summarize`,
						).length,
					{ timeout: 10_000 },
				)
				.toBe(index + 1);
			const request = daemonProject.mock.requestBodies.filter(
				(candidate) => candidate.path === `/session/${sessionId}/summarize`,
			)[index];
			expect(request?.method).toBe("POST");
			expect(JSON.parse(request?.body ?? "null")).toEqual({
				providerID: "opencode",
				modelID,
			});
			expect(
				daemonProject.mock.requestBodies
					.slice(requestsBefore)
					.some((candidate) =>
						/\/(?:prompt_async|message)$/.test(candidate.path),
					),
			).toBe(false);
			if (index > 0)
				daemonProject.mock.injectSSEEvents([
					{
						type: "message.part.updated",
						properties: {
							part: {
								id: "prt_compact_0",
								sessionID: sessionId,
								messageID: "msg_compact_0",
								type: "compaction",
								auto: false,
							},
						},
					},
				]);
			// summarize has no recorded prompt stream; deliver its busy event
			// before waiting for the shell to report a running turn.
			daemonProject.mock.injectSSEEvents([
				{
					type: "session.status",
					properties: { sessionID: sessionId, status: { type: "busy" } },
				},
			]);
			await client.waitForTurnStart(sessionId);
			await client.waitFor("shell", {
				predicate: (frame) =>
					frame["_tag"] === "upsert" &&
					(frame["item"] as { id: string; compacting?: string }).id ===
						sessionId &&
					Boolean((frame["item"] as { compacting?: string }).compacting),
			});

			const properties = {
				sessionID: sessionId,
				messageID: `msg_compact_${index}`,
				timestamp: Date.now(),
				reason: "manual",
			};
			const summaryId = `msg_summary_${index}`;
			const summaryInfo = {
				id: summaryId,
				sessionID: sessionId,
				role: "assistant",
				parentID: properties.messageID,
				modelID,
				providerID: "opencode",
				mode: "build",
				agent: "build",
				path: { cwd: process.cwd(), root: process.cwd() },
				time: { created: Date.now() },
				summary: true,
				cost: 0.01,
				tokens: {
					input: 170_000,
					output: 1_000,
					reasoning: 0,
					cache: { read: 0, write: 0 },
				},
			};
			daemonProject.mock.injectSSEEvents([
				{
					type: "message.updated",
					properties: {
						info: {
							id: `msg_unrelated_tui_${index}`,
							sessionID: sessionId,
							role: "user",
							time: { created: Date.now() },
						},
					},
				},
				{
					type: "message.updated",
					properties: {
						info: {
							id: properties.messageID,
							sessionID: sessionId,
							role: "user",
							time: { created: Date.now() },
							agent: "build",
							model: { providerID: "opencode", modelID },
						},
					},
				},
				{
					type: "message.part.updated",
					properties: {
						part: {
							id: `prt_compact_${index}`,
							sessionID: sessionId,
							messageID: properties.messageID,
							type: "compaction",
							auto: false,
						},
					},
				},
				{ type: "message.updated", properties: { info: summaryInfo } },
				{
					type: "session.status",
					properties: { sessionID: sessionId, status: { type: "busy" } },
				},
			]);
			const unrelated = await client.waitForTranscriptMessage(
				(message) => message.id === `msg_unrelated_tui_${index}`,
				sessionId,
			);
			expect(unrelated.inputId).toBeUndefined();
			if (mode !== "legacy-only" && mode !== "summary-only") {
				daemonProject.mock.injectSSEEvents([
					{ type: "session.next.compaction.started", properties },
					{
						type: "session.next.compaction.delta",
						properties: { ...properties, text: "Summary in progress" },
					},
				]);
			}
			// The history adapter fills time.completed from updated_at even for
			// streaming rows. Wait for delivery by identity, then check the outcome.
			const announcedSummary = await client.waitForTranscriptMessage(
				(message) => message.id === summaryId,
				sessionId,
			);
			expect(announcedSummary.contextTokens).toBeUndefined();
			const legacy = () =>
				daemonProject.mock.injectSSEEvents([
					{ type: "session.compacted", properties: { sessionID: sessionId } },
				]);
			const next = () =>
				daemonProject.mock.injectSSEEvents([
					{
						type: "session.next.compaction.ended",
						properties: {
							...properties,
							text: "Summary",
							recent: "Recent conversation",
						},
					},
				]);
			if (mode !== "summary-only") {
				if (mode === "legacy-first" || mode === "legacy-only") legacy();
				if (mode !== "legacy-only") next();
				if (mode === "next-first") legacy();
				if (mode !== "next-only") legacy();
				if (mode !== "legacy-only") next();
			}
			// A transport completion cannot claim success before the summary
			// message itself finishes. The rename fences the injected events.
			daemonProject.mock.injectSSEEvents([
				{
					type: "session.updated",
					properties: {
						info: {
							id: sessionId,
							title: `Awaiting summary ${index}`,
						},
					},
				},
			]);
			await client.waitFor("shell", {
				predicate: (frame) =>
					frame["_tag"] === "upsert" &&
					(frame["item"] as { title: string }).title ===
						`Awaiting summary ${index}`,
			});
			expect(
				(await persistedCompactions(daemonProject, sessionId)).events,
			).toHaveLength(index);
			const notice = client.waitForTranscriptMessage(
				(message) =>
					message.parts?.some(
						(part) =>
							part.type === "compaction" && part.text === "Context compacted",
					) === true,
				sessionId,
			);
			const ended = client.waitForTurnEnd(sessionId);
			// The summary is billed against the old large context. Its usage must
			// not resurrect that context gauge after the compaction notice.
			const summary = client.waitForTranscriptMessage(
				(message) => message.id === summaryId && message.contextTokens === 0,
				sessionId,
			);
			daemonProject.mock.injectSSEEvents([
				{
					type: "message.updated",
					properties: {
						info: {
							...summaryInfo,
							time: { ...summaryInfo.time, completed: Date.now() },
						},
					},
				},
				{
					type: "session.status",
					properties: { sessionID: sessionId, status: { type: "idle" } },
				},
			]);
			const [row, summaryMessage, message] = await Promise.all([
				ended,
				summary,
				notice,
			]);
			finishSummarize();
			expect(row.status).toBe("idle");
			expect(row.compacting).toBeUndefined();
			const echo = await client.waitForTranscriptMessage(
				(message) =>
					message.id === properties.messageID && message.inputId === inputId,
				sessionId,
			);
			const stored = await persistedCompactions(daemonProject, sessionId);
			expect(stored.events.map((event) => JSON.parse(event.data))).toEqual(
				Array.from({ length: index + 1 }, () => ({
					sessionId,
					state: "completed",
					detail: "Context compacted",
				})),
			);
			expect(stored.parts).toHaveLength(index + 1);
			evidence.push({
				request,
				announcedSummary,
				message,
				row,
				summaryMessage,
				echo,
				stored,
			});
		}
		// An older keyed completion may be redelivered after a newer cycle.
		const cursor = client.getReceived().length;
		daemonProject.mock.injectSSEEvents([
			{
				type: "session.next.compaction.ended",
				properties: {
					sessionID: sessionId,
					messageID: "msg_compact_0",
					timestamp: Date.now(),
					reason: "manual",
					text: "Summary",
					recent: "Recent conversation",
				},
			},
			{
				type: "session.updated",
				properties: {
					info: {
						id: sessionId,
						projectID: "compaction-test",
						directory: process.cwd(),
						title: "Compaction replay checked",
						version: "1.3.0",
						time: { created: Date.now(), updated: Date.now() },
					},
				},
			},
		]);
		await client.waitFor("shell", {
			cursor,
			predicate: (frame) =>
				frame["_tag"] === "upsert" &&
				(frame["item"] as { id: string; title: string }).id === sessionId &&
				(frame["item"] as { title: string }).title ===
					"Compaction replay checked",
		});

		const reconnected = await daemonProject.connectWsClient();
		await reconnected.viewSession(sessionId);
		await reconnected.waitForTranscriptMessage(
			(message) =>
				message.parts?.some((part) => part.type === "compaction") === true,
			sessionId,
		);
		const history = await reconnected.loadMoreHistory(sessionId);
		const transcript = applyTranscriptEnvelope(
			{
				rows: [],
				pending: [],
				pages: new Map(),
				previews: new Map(),
				hwm: null,
				hasMore: false,
				status: { _tag: "cold" },
				project: "integration-test",
				waiting: new Map(),
				partOrder: new Map(),
			},
			{
				_tag: "snapshot",
				rows: history.messages.flatMap(detailRowsOf),
				sequence: 1,
			},
		);
		openSessionForSetup(sessionId, "integration-test");
		applyGetModelsResponse(await client.getModels(sessionId), sessionId);
		const messages = testMessages(sessionId);
		messages.contextPercent = 85;
		setMessages(messages, historyToChatMessages(transcript.rows));
		restoreContextFromMessages(messages);
		expect(messages.contextPercent).toBe(0);
		expect(
			(await persistedCompactions(daemonProject, sessionId)).parts,
		).toHaveLength(2);
		expect(
			(await persistedCompactions(daemonProject, sessionId)).events,
		).toHaveLength(2);
		saveEvidence(mode, {
			sessionId,
			evidence,
			history,
			contextPercent: messages.contextPercent,
		});
	}, 45_000);

	it.each([
		"/compact explain this",
		"Please run /compact",
	])("keeps a non-bare command as ordinary prompt text (%s)", async (text) => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "opencode/big-pickle",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		await client.sendMessage(text);
		await client.waitForTurnEnd();
		const prompts = daemonProject.mock.requestBodies.filter(
			(request) => request.path === `/session/${sessionId}/prompt_async`,
		);
		expect(prompts).toHaveLength(1);
		expect(JSON.parse(prompts[0]?.body ?? "null")).toMatchObject({
			parts: [{ type: "text", text }],
		});
		expect(
			daemonProject.mock.requestBodies.some((request) =>
				request.path.endsWith("/summarize"),
			),
		).toBe(false);
		saveEvidence(
			text.startsWith("/") ? "command-with-arguments" : "embedded-command",
			prompts,
		);
	});

	it("keeps a failed submitted summarize indeterminate across an unowned Stop idle", async () => {
		const daemonProject = await createDaemonProject(recording(500), {
			defaultModel: "opencode/big-pickle",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("No OpenCode session was created");
		seedNativeUserTurn(daemonProject, sessionId, "big-pickle");
		client.clearReceived();
		await client.sendMessage("/compact");
		const notice = await client.waitForTranscriptMessage(
			(message) =>
				message.parts?.some(
					(part) => part.type === "compaction" && part["failed"] === true,
				) === true,
		);
		const stored = await persistedCompactions(daemonProject, sessionId);
		expect(stored.events).toHaveLength(1);
		expect(stored.parts).toHaveLength(1);
		expect(JSON.parse(stored.events[0]?.data ?? "null")).toMatchObject({
			state: "failed",
		});
		// CONTRACT.md 1119-1121: the arm's probe and cancel rows share the outbox and name the
		// Run, so the summarize is read from its own send row.
		const state = () =>
			Effect.runPromise(
				Effect.gen(function* () {
					return yield* (yield* SqlClient.SqlClient)`SELECT run.status, run.started_at, command.error_code FROM provider_runs run
				JOIN provider_command_outbox command ON command.run_id = run.id
				WHERE run.session_id = ${sessionId} AND command.effect_type = 'send_turn'`;
				}).pipe(
					Effect.provide(
						SqliteClient.layer({ filename: daemonProject.eventsDbPath }),
					),
				),
			);
		await expect.poll(state).toEqual([
			{
				status: "pending",
				started_at: null,
				error_code: "delivery_indeterminate",
			},
		]);
		const stopProof = () =>
			Effect.runPromise(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient;
					return {
						commands: yield* sql<{
							status: string;
							provider_process_id: string | null;
							payload_json: string;
						}>`SELECT status, provider_process_id, payload_json FROM provider_command_outbox
							WHERE session_id = ${sessionId} AND effect_type = 'interrupt_turn'`,
						nativeIdle: yield* sql`SELECT sequence, data, metadata FROM events
							WHERE session_id = ${sessionId} AND provider = 'opencode' AND type = 'session.status'
							AND json_extract(data, '$.status') = 'idle' AND json_extract(metadata, '$.runId') IS NULL
							AND sequence > (SELECT MAX(sequence) FROM events WHERE session_id = ${sessionId} AND type = 'interrupt.requested')`,
						terminals: yield* sql`SELECT type, data, metadata FROM events
							WHERE session_id = ${sessionId} AND type IN ('run.started', 'turn.completed', 'turn.interrupted', 'turn.error')`,
					};
				}).pipe(
					Effect.provide(
						SqliteClient.layer({ filename: daemonProject.eventsDbPath }),
					),
				),
			);
		daemonProject.mock.setExactResponse(
			"POST",
			`/session/${sessionId}/abort`,
			200,
			true,
		);
		let stopSettled = false;
		const stopped = client
			.cancelSession(sessionId)
			.then(
				() => ({ _tag: "completed" as const }),
				(error: unknown) => ({ _tag: "failed" as const, error }),
			)
			.finally(() => {
				stopSettled = true;
			});
		await expect
			.poll(() =>
				daemonProject.mock.diagnostics.some(
					(request) =>
						request.event === "request" &&
						request.detail?.split("?")[0] ===
							`POST /session/${sessionId}/abort`,
				),
			)
			.toBe(true);
		await expect
			.poll(async () =>
				(await stopProof()).commands.map(({ status }) => status),
			)
			.toEqual(["completed"]);
		// Native idle has no intake identity: it cannot settle a submitted send
		// whose user echo never arrived, even after the abort was acknowledged.
		daemonProject.mock.injectSSEEvents([
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "idle" } },
			},
		]);
		await expect
			.poll(async () => (await stopProof()).nativeIdle.length)
			.toBeGreaterThan(0);
		const proof = await stopProof();
		expect(proof.commands).toMatchObject([
			{
				status: "completed",
				provider_process_id: expect.stringMatching(/^opencode:/),
			},
		]);
		expect(proof.terminals).toEqual([]);
		expect(stopSettled).toBe(false);
		await client.close();
		expect(await stopped).toMatchObject({
			_tag: "failed",
			error: expect.any(Error),
		});
		await expect.poll(state).toEqual([
			{
				status: "pending",
				started_at: null,
				error_code: "delivery_indeterminate",
			},
		]);
		saveEvidence("summarize-failed", {
			notice,
			stored,
			state: await state(),
			stop: proof,
		});
	});

	it("translates delta-first progress and a provider compaction error", async () => {
		const daemonProject = await createDaemonProject(recording(), {
			defaultModel: "opencode/big-pickle",
		});
		harness = daemonProject;
		const client = await daemonProject.connectWsClient();
		await client.waitForInitialState();
		const sessionId = client.getActiveSessionId();
		if (!sessionId) throw new Error("No OpenCode session was created");
		seedNativeUserTurn(daemonProject, sessionId, "big-pickle");
		let finishSummarize = () => {};
		daemonProject.mock.summarizeHold = new Promise<void>((resolve) => {
			finishSummarize = resolve;
		});
		await client.sendMessage("/compact");
		await expect
			.poll(() =>
				daemonProject.mock.requestBodies.some(
					(request) => request.path === `/session/${sessionId}/summarize`,
				),
			)
			.toBe(true);
		daemonProject.mock.injectSSEEvents([
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "busy" } },
			},
			{
				type: "session.next.compaction.delta",
				properties: {
					sessionID: sessionId,
					messageID: "msg_failed_compact",
					timestamp: Date.now(),
					text: "Partial summary",
				},
			},
			{
				type: "message.updated",
				properties: {
					info: {
						id: "msg_failed_compact",
						sessionID: sessionId,
						role: "user",
						time: { created: Date.now() },
					},
				},
			},
			{
				type: "message.part.updated",
				properties: {
					part: {
						id: "prt_failed_compact",
						sessionID: sessionId,
						messageID: "msg_failed_compact",
						type: "compaction",
						auto: false,
					},
				},
			},
			{
				type: "session.error",
				properties: {
					sessionID: sessionId,
					error: {
						name: "UnknownError",
						data: { message: "Summary unavailable" },
					},
				},
			},
			{
				type: "session.status",
				properties: { sessionID: sessionId, status: { type: "idle" } },
			},
		]);
		const notice = await client.waitForTranscriptMessage(
			(message) =>
				message.parts?.some(
					(part) => part.type === "compaction" && part["failed"] === true,
				) === true,
		);
		const stored = await persistedCompactions(daemonProject, sessionId);
		const echo = await client.waitForTranscriptMessage(
			(message) =>
				message.id === "msg_failed_compact" && message.inputId !== undefined,
			sessionId,
		);
		finishSummarize();
		expect(stored.events.map((event) => JSON.parse(event.data))).toEqual([
			{
				sessionId,
				state: "failed",
				detail: "Compaction failed: Summary unavailable",
			},
		]);
		saveEvidence("provider-compaction-error", { notice, stored, echo });
	});
});
