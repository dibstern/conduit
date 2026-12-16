// test/unit/provider/project-event-sink-permission-mode.test.ts
//
// The SDK is the source of truth for a session's permission mode, so a
// translator-reported change has to reach all three places conduit keeps one:
// the durable event log, the project's in-memory override (which the *next*
// turn reads), and the connected clients' picker.

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { ProviderRuntimeEvent } from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import { createProjectEventSink } from "../../../src/lib/provider/project-event-sink.js";
import type { SessionPermissionMode } from "../../../src/lib/shared-types.js";

const modeChanged = (mode: SessionPermissionMode): ProviderRuntimeEvent => ({
	eventId: `evt_${mode}`,
	sessionId: "ses-1",
	type: "session.permission_mode_changed",
	data: { sessionId: "ses-1", mode },
	metadata: {},
	providerId: "claude",
	providerRefs: {},
	rawSource: { kind: "test.provider-runtime" },
	createdAt: Date.now(),
});

describe("createProjectEventSink — SDK-reported permission mode", () => {
	it("hands the change to ingestion and updates the live override", async () => {
		const ingest = vi.fn(() => Effect.succeed(1));
		const applied: SessionPermissionMode[] = [];
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: { ingest },
			applyReportedPermissionMode: (mode) =>
				Effect.sync(() => {
					applied.push(mode);
				}),
		});
		const event = modeChanged("acceptEdits");

		await Effect.runPromise(sink.push(event));

		expect(ingest).toHaveBeenCalledWith(event);
		expect(applied).toEqual(["acceptEdits"]);
	});

	// The override drives the next turn's query options; an ingestion failure
	// that swallowed it would leave the SDK and conduit disagreeing again.
	it("still updates the live override when ingestion fails", async () => {
		const applied: SessionPermissionMode[] = [];
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: { ingest: () => Effect.die(new Error("ingestion down")) },
			applyReportedPermissionMode: (mode) =>
				Effect.sync(() => {
					applied.push(mode);
				}),
		});

		await Effect.runPromise(Effect.exit(sink.push(modeChanged("plan"))));

		expect(applied).toEqual(["plan"]);
	});
});
