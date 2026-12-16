// Integration test: EventSink -> ProviderRuntimeIngestion -> SQLite read query
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { ProviderRuntimeIngestionTag } from "../../../src/lib/domain/project-services/Services/provider-runtime-ingestion-service.js";
import { ClaudeEventPersistEffectTag } from "../../../src/lib/persistence/effect/claude-event-persist-effect.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { ProjectionRunnerEffectTag } from "../../../src/lib/persistence/effect/projection-runner-effect.js";
import { ReadQueryEffectTag } from "../../../src/lib/persistence/effect/read-query-effect.js";
import { canonicalEvent } from "../../../src/lib/persistence/events.js";
import { createProjectEventSink } from "../../../src/lib/provider/project-event-sink.js";
import { makeTestProviderRuntimeIngestionLive } from "../../helpers/daemon-turns.js";
import {
	makeMessageCreatedEvent,
	makeTextDelta,
} from "../../helpers/persistence-factories.js";
import { providerRuntimeEventFromCanonical } from "../../helpers/provider-runtime-event.js";

describe("EventSink Effect persistence integration", () => {
	it.effect(
		"persisted Claude events are readable through ReadQueryEffect",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "conduit-project-sink-effect-"));
			const layer = makeTestProviderRuntimeIngestionLive().pipe(
				Layer.provideMerge(
					makePersistenceEffectLayer(join(dir, "events.db"), "test-project"),
				),
			);

			return Effect.gen(function* () {
				const eventStore = yield* EventStoreEffectTag;
				const runner = yield* ProjectionRunnerEffectTag;
				yield* runner.recover();
				const creation = yield* eventStore.append(
					canonicalEvent(
						"session.created",
						"s1",
						{ sessionId: "s1", title: "Claude Session", provider: "claude" },
						{ provider: "claude" },
					),
				);
				yield* runner.projectEvent(creation);
				const ingestion = yield* ProviderRuntimeIngestionTag;
				const readQuery = yield* ReadQueryEffectTag;
				const sink = createProjectEventSink({
					sessionId: "s1",
					ingestion,
				});

				yield* sink.push(
					providerRuntimeEventFromCanonical(
						makeMessageCreatedEvent("s1", "m1", {
							role: "assistant",
						}),
					),
				);
				yield* sink.push(
					providerRuntimeEventFromCanonical(
						makeTextDelta("s1", "m1", "Hello from Claude"),
					),
				);

				const messages = yield* readQuery.getSessionMessagesWithParts("s1");
				expect(messages.length).toBeGreaterThanOrEqual(1);
				expect(messages.find((m) => m.role === "assistant")).toBeDefined();
			}).pipe(
				Effect.provide(layer),
				Effect.ensuring(
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
				),
			);
		},
	);

	// The sink no longer reaches ClaudeEventPersist, but its other writers still do.
	it.effect(
		"ClaudeEventPersist does not create a session row for a missing compatibility event",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "conduit-project-sink-effect-"));
			const layer = makePersistenceEffectLayer(
				join(dir, "events.db"),
				"test-project",
			);

			return Effect.gen(function* () {
				const persist = yield* ClaudeEventPersistEffectTag;
				const readQuery = yield* ReadQueryEffectTag;
				const eventStore = yield* EventStoreEffectTag;

				const result = yield* Effect.result(
					persist.persistEvent(
						makeMessageCreatedEvent("s-claude", "m1", { role: "assistant" }),
					),
				);

				expect(result).toMatchObject({
					_tag: "Failure",
					failure: {
						_tag: "ClaudeSessionLifecycleError",
						reason: "missing-session",
					},
				});
				const sessions = yield* readQuery.listSessions({
					projectIds: ["test-project"],
				});
				const events = yield* eventStore.readAllBySession("s-claude");
				expect(sessions).toEqual([]);
				expect(events).toEqual([]);
			}).pipe(
				Effect.provide(layer),
				Effect.ensuring(
					Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
				),
			);
		},
	);
});
