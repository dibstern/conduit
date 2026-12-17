import { Deferred, Effect } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ProviderRuntimeEventPayloadMap,
	ProviderRuntimeEventType,
} from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import { PendingInteractionCancelled } from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import type { MissingPendingInteractions } from "../../../src/lib/provider/errors.js";
import { createProjectEventSink } from "../../../src/lib/provider/project-event-sink.js";
import {
	type EffectProjectionHarness,
	makeEffectProjectionHarness,
} from "../../helpers/effect-projection-harness.js";
import { providerRuntimeEvent } from "../../helpers/provider-runtime-event.js";

function makeEvent<T extends ProviderRuntimeEventType>(
	type: T,
	data: ProviderRuntimeEventPayloadMap[T],
	metadata: Record<string, unknown> = {},
) {
	return {
		eventId: `evt_${Math.random()}`,
		sessionId: "ses-1",
		type,
		data,
		metadata,
		providerId: "claude",
		providerRefs: {},
		rawSource: { kind: "test.provider-runtime" },
		createdAt: Date.now(),
	};
}

const harnesses: EffectProjectionHarness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.dispose();
});

/** A store holding session ses-1, written through the real ProviderRuntimeIngestion. */
async function sessionStore() {
	const harness = makeEffectProjectionHarness();
	harnesses.push(harness);
	await harness.ingest(
		providerRuntimeEvent("session.created", "ses-1", {
			sessionId: "ses-1",
			title: "Sink",
			provider: "claude",
		}),
	);
	return harness;
}

const storedTypes = async (harness: EffectProjectionHarness) =>
	(await harness.storedEvents("ses-1")).map((event) => event.type);

describe("createProjectEventSink — persistence", () => {
	it("delegates provider output to ProviderRuntimeIngestion", async () => {
		const event = makeEvent("text.delta", {
			messageId: "msg_1",
			partId: "part_1",
			text: "Hello",
		});
		const ingestion = {
			ingest: vi.fn(() => Effect.succeed(1)),
		};
		const sink = createProjectEventSink({ sessionId: "ses-1", ingestion });

		await Effect.runPromise(sink.push(event));
		expect(ingestion.ingest).toHaveBeenCalledWith(event);
	});

	it("returns ProviderRuntimeIngestion failures in the Effect error channel", async () => {
		const event = makeEvent("text.delta", {
			messageId: "msg_1",
			partId: "part_1",
			text: "Hello",
		});
		const ingestionError = new SqlError({
			reason: new UnknownError({
				cause: "ingestion failed",
				message: "ingestion failed",
			}),
		});
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: {
				ingest: vi.fn(() => Effect.fail(ingestionError)),
			},
		});

		const result = await Effect.runPromise(Effect.result(sink.push(event)));

		expect(result._tag).toBe("Failure");
		if (result._tag === "Failure") {
			expect(result.failure).toBe(ingestionError);
		}
	});

	it("persists the translated provider output", async () => {
		const harness = await sessionStore();
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: harness.ingestion,
		});

		await Effect.runPromise(
			sink.push(
				makeEvent("message.created", {
					messageId: "msg_1",
					role: "assistant",
					sessionId: "ses-1",
				}),
			),
		);
		await Effect.runPromise(
			sink.push(
				makeEvent("tool.completed", {
					messageId: "msg_1",
					partId: "tool_1",
					result: "ok",
					outcome: "succeeded",
				}),
			),
		);

		expect(await storedTypes(harness)).toEqual([
			"session.created",
			"message.created",
			"tool.started",
			"tool.completed",
		]);
	});
});

describe("createProjectEventSink — permission/question", () => {
	it("rejects permission and question requests with a typed error when the pending interaction port is missing", async () => {
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: { ingest: () => Effect.succeed(0) },
		});

		const permissionResult = await Effect.runPromise(
			Effect.result(
				sink.requestPermission({
					requestId: "req_1",
					toolName: "Bash",
					toolInput: { command: "whoami" },
					sessionId: "ses-1",
					turnId: "turn_1",
					providerItemId: "toolu_1",
				}),
			),
		);
		expect(permissionResult).toMatchObject({
			_tag: "Failure",
			failure: {
				_tag: "MissingPendingInteractions",
				operation: "requestPermission",
				sessionId: "ses-1",
			} satisfies Partial<MissingPendingInteractions>,
		});

		const questionResult = await Effect.runPromise(
			Effect.result(
				sink.requestQuestion({
					requestId: "que_1",
					questions: [
						{
							question: "Continue?",
							header: "Confirm",
							options: [{ label: "Yes", description: "Continue" }],
						},
					],
				}),
			),
		);
		expect(questionResult).toMatchObject({
			_tag: "Failure",
			failure: {
				_tag: "MissingPendingInteractions",
				operation: "requestQuestion",
				sessionId: "ses-1",
			} satisfies Partial<MissingPendingInteractions>,
		});
	});

	it.each([
		"once",
		"reject",
	] as const)("tracks permission=%s and question replay state through the pending interaction port", async (decision) => {
		let resolvePermission:
			| ((response: { decision: "once" | "always" | "reject" }) => void)
			| undefined;
		let resolveQuestion:
			| ((answers: Record<string, unknown>) => void)
			| undefined;
		// Ingestion registers each waiter after its ask is stored.
		const permissionBegun = Deferred.makeUnsafe<void>();
		const questionBegun = Deferred.makeUnsafe<void>();
		const pendingInteractions = {
			beginPermissionRequest: vi.fn((_entry: { requestId: string }) =>
				Effect.sync(() => {
					const promise = new Promise<{
						decision: "once" | "always" | "reject";
					}>((resolve) => {
						resolvePermission = resolve;
					});
					return {
						awaitResponse: Effect.promise(() => promise),
					};
				}).pipe(Effect.tap(() => Deferred.succeed(permissionBegun, undefined))),
			),
			resolvePermissionRequest: vi.fn((_requestId, response) =>
				Effect.sync(() => {
					resolvePermission?.(response);
					return true;
				}),
			),
			beginQuestionRequest: vi.fn((_entry: { requestId: string }) =>
				Effect.sync(() => {
					const promise = new Promise<Record<string, unknown>>((resolve) => {
						resolveQuestion = resolve;
					});
					return {
						awaitAnswers: Effect.promise(() => promise),
					};
				}).pipe(Effect.tap(() => Deferred.succeed(questionBegun, undefined))),
			),
			resolveQuestionRequest: vi.fn((_requestId, answers) =>
				Effect.sync(() => {
					resolveQuestion?.(answers);
					return true;
				}),
			),
		};
		const harness = await sessionStore();
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: harness.ingestion,
			pendingInteractions,
		});

		const permission = Effect.runPromise(
			sink.requestPermission({
				requestId: "req_1",
				toolName: "Bash",
				toolInput: { command: "whoami" },
				sessionId: "ses-1",
				turnId: "turn_1",
				providerItemId: "toolu_1",
				always: ["Bash"],
			}),
		);
		await Effect.runPromise(Deferred.await(permissionBegun));
		const permissionId =
			pendingInteractions.beginPermissionRequest.mock.calls[0]?.[0].requestId;
		expect(permissionId).toBeTypeOf("string");
		expect(permissionId).not.toBe("req_1");
		expect(pendingInteractions.beginPermissionRequest).toHaveBeenCalledWith({
			requestId: permissionId,
			sessionId: "ses-1",
			toolName: "Bash",
			toolInput: { command: "whoami" },
			always: ["Bash"],
		});
		await Effect.runPromise(
			sink.resolvePermission(permissionId ?? "", { decision }),
		);
		await expect(permission).resolves.toEqual({ decision });
		expect(pendingInteractions.resolvePermissionRequest).toHaveBeenCalledWith(
			permissionId,
			{ decision },
		);

		const question = Effect.runPromise(
			sink.requestQuestion({
				requestId: "que_1",
				questions: [
					{
						question: "Continue?",
						header: "Confirm",
						options: [{ label: "Yes", description: "Continue" }],
						multiSelect: false,
						custom: true,
					},
				],
			}),
		);
		await Effect.runPromise(Deferred.await(questionBegun));
		const questionId =
			pendingInteractions.beginQuestionRequest.mock.calls[0]?.[0].requestId;
		expect(questionId).toBeTypeOf("string");
		expect(questionId).not.toBe("que_1");
		expect(pendingInteractions.beginQuestionRequest).toHaveBeenCalledWith({
			requestId: questionId,
			sessionId: "ses-1",
			questions: [
				{
					question: "Continue?",
					header: "Confirm",
					options: [{ label: "Yes", description: "Continue" }],
					multiSelect: false,
				},
			],
		});
		await Effect.runPromise(
			sink.resolveQuestion(questionId ?? "", { "0": "Yes" }),
		);
		await expect(question).resolves.toEqual({ "0": "Yes" });
		expect(pendingInteractions.resolveQuestionRequest).toHaveBeenCalledWith(
			questionId,
			{ "0": "Yes" },
		);
	});

	it.each([
		{
			answers: { "0": "Safe", "1": "private-token", "2": ["private-code"] },
			stored: { "0": "Safe", "1": "[redacted]", "2": "[redacted]" },
		},
		{ answers: { "1": "private-token" }, stored: { "1": "[redacted]" } },
	])("persists redacted secret answers while returning originals: $answers", async ({
		answers,
		stored,
	}) => {
		const harness = await sessionStore();
		const deferred = Deferred.makeUnsafe<Record<string, unknown>>();
		const pendingInteractions = {
			beginPermissionRequest: () =>
				Effect.succeed({
					awaitResponse: Effect.succeed({ decision: "reject" as const }),
				}),
			resolvePermissionRequest: () => Effect.succeed(true),
			beginQuestionRequest: vi.fn((_entry: { requestId: string }) =>
				Effect.succeed({ awaitAnswers: Deferred.await(deferred) }),
			),
			resolveQuestionRequest: (_id: string, reply: Record<string, unknown>) =>
				Deferred.succeed(deferred, reply),
		};
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			providerId: "codex",
			ingestion: harness.ingestion,
			pendingInteractions,
		});
		const original = Object.freeze(answers);
		const reply = Effect.runPromise(
			sink.requestQuestion({
				requestId: "native-question",
				questions: [
					{ question: "Route?", header: "Route", options: [] },
					{ question: "Token?", header: "Token", options: [], isSecret: true },
					{ question: "Code?", header: "Code", options: [], isSecret: true },
				],
			}),
		);
		await vi.waitFor(() =>
			expect(pendingInteractions.beginQuestionRequest).toHaveBeenCalledOnce(),
		);
		const id =
			pendingInteractions.beginQuestionRequest.mock.calls[0]?.[0].requestId;
		await Effect.runPromise(sink.resolveQuestion(id ?? "", original));
		await expect(reply).resolves.toBe(original);
		const events = await harness.storedEvents("ses-1");
		expect(
			events.find((event) => event.type === "question.resolved")?.data,
		).toMatchObject({ answers: stored });
		expect(JSON.stringify(events)).not.toContain("private-token");
		expect(JSON.stringify(events)).not.toContain("private-code");
	});
});

describe("createProjectEventSink — permission delegation", () => {
	// Conduit passes the real permissionMode to the SDK, which resolves the
	// escalating modes (acceptEdits / bypassPermissions / auto / dontAsk) before
	// canUseTool is reached. So anything arriving here is a genuine ask, whatever
	// the session's mode -- conduit no longer re-decides it with a tool taxonomy
	// of its own, which is what used to make "acceptEdits" disagree with the SDK
	// about which tools count as edits.
	const request = {
		requestId: "req_auto",
		toolName: "Edit",
		toolInput: { file_path: "/tmp/example.ts" },
		sessionId: "ses-1",
		turnId: "turn_1",
		providerItemId: "toolu_1",
	};

	const makePendingInteractions = () => {
		const beginPermissionRequest = vi.fn(() =>
			Effect.succeed({
				awaitResponse: Effect.succeed({ decision: "once" as const }),
			}),
		);
		return {
			beginPermissionRequest,
			port: {
				beginPermissionRequest,
				resolvePermissionRequest: vi.fn(() => Effect.succeed(true)),
				beginQuestionRequest: vi.fn(() =>
					Effect.succeed({ awaitAnswers: Effect.succeed({}) }),
				),
				resolveQuestionRequest: vi.fn(() => Effect.succeed(true)),
			},
		};
	};

	// The sink takes no permission-mode input at all any more, so there is no
	// mode axis left to vary -- that absence IS the delegation. What remains is
	// the tool axis, which is where conduit's own taxonomy used to disagree with
	// the SDK's: "Edit"/"Write"/"NotebookEdit" were auto-approved under
	// acceptEdits and everything else was not.
	it.each([
		{ toolName: "Edit" },
		{ toolName: "Write" },
		{ toolName: "NotebookEdit" },
		{ toolName: "Bash" },
		{ toolName: "mcp__foo__bar" },
	])("surfaces the ask for tool=$toolName", async ({ toolName }) => {
		const { beginPermissionRequest, port } = makePendingInteractions();
		const harness = await sessionStore();
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: harness.ingestion,
			pendingInteractions: port,
		});

		await expect(
			Effect.runPromise(sink.requestPermission({ ...request, toolName })),
		).resolves.toEqual({ decision: "once" });

		expect(beginPermissionRequest).toHaveBeenCalledOnce();
	});

	// The ask and however it ends are canonical events, as for OpenCode: they
	// wake a snoozed session and clear its pending approval. Nothing more: the
	// SDK's own auto-allows never reach here, so none is fabricated.
	const recorded = async (
		ask: (
			sink: ReturnType<typeof createProjectEventSink>,
		) => Effect.Effect<unknown, unknown>,
		port: Parameters<typeof createProjectEventSink>[0]["pendingInteractions"],
	) => {
		const harness = await sessionStore();
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			providerId: "claude",
			ingestion: harness.ingestion,
			...(port ? { pendingInteractions: port } : {}),
		});
		await Effect.runPromise(Effect.exit(ask(sink)));
		return (await harness.storedEvents("ses-1"))
			.filter((event) => event.type !== "session.created")
			.map((event) => ({
				type: event.type,
				data: event.data as Record<string, unknown>,
			}));
	};

	it("records the ask and the answer", async () => {
		const { port } = makePendingInteractions();
		const events = await recorded(
			(sink) => sink.requestPermission(request),
			port,
		);
		const asked = events[0];
		expect(asked?.data["id"]).not.toBe("req_auto");
		expect(events).toEqual([
			{
				type: "permission.asked",
				data: {
					id: expect.any(String),
					providerRequestId: "req_auto",
					providerProcessId: expect.any(String),
					sessionId: "ses-1",
					toolName: "Edit",
					input: { file_path: "/tmp/example.ts" },
					always: [],
				},
			},
			{
				type: "permission.resolved",
				data: {
					id: asked?.data["id"],
					providerRequestId: "req_auto",
					providerProcessId: asked?.data["providerProcessId"],
					decision: "once",
				},
			},
		]);
	});

	it("records an ask that ends unanswered as rejected", async () => {
		const { port } = makePendingInteractions();
		const cancelled = {
			...port,
			beginPermissionRequest: () =>
				Effect.succeed({
					awaitResponse: Effect.fail(
						new PendingInteractionCancelled({
							requestId: "req_auto",
							sessionId: "ses-1",
							reason: "disposed",
						}),
					),
				}),
		};
		const events = await recorded(
			(sink) => sink.requestPermission(request),
			cancelled,
		);
		expect(events[0]?.data["id"]).not.toBe("req_auto");
		expect(events.at(-1)).toEqual({
			type: "permission.resolved",
			data: {
				id: events[0]?.data["id"],
				providerRequestId: "req_auto",
				providerProcessId: events[0]?.data["providerProcessId"],
				decision: "reject",
			},
		});
	});

	const question = {
		requestId: "toolu_q",
		toolUseId: "toolu_q",
		questions: [{ question: "Carry on?", header: "Carry on", options: [] }],
	};
	const cancelledQuestion = (recovered: boolean) => {
		const { port } = makePendingInteractions();
		return {
			...port,
			beginQuestionRequest: () =>
				Effect.succeed({
					awaitAnswers: Effect.fail(
						new PendingInteractionCancelled({
							requestId: "toolu_q",
							sessionId: "ses-1",
							reason: "disposed",
							...(recovered ? { recovered: true as const } : {}),
						}),
					),
				}),
		};
	};

	it("leaves a question kept for recovery pending", async () => {
		expect(
			(
				await recorded(
					(sink) => sink.requestQuestion(question),
					cancelledQuestion(true),
				)
			).map((event) => event.type),
		).toEqual(["question.asked"]);
	});

	it("records a question cancelled for good as resolved with no answers", async () => {
		const events = await recorded(
			(sink) => sink.requestQuestion(question),
			cancelledQuestion(false),
		);
		expect(events[0]?.data["id"]).not.toBe("toolu_q");
		expect(events.at(-1)).toEqual({
			type: "question.resolved",
			data: {
				id: events[0]?.data["id"],
				providerRequestId: "toolu_q",
				providerProcessId: events[0]?.data["providerProcessId"],
				answers: {},
			},
		});
	});
});
