// test/unit/provider/project-event-sink-permission-mode.test.ts
//
// The SDK is the source of truth for a session's permission mode, so a
// translator-reported change has to reach the durable event log: its
// projection is the session row the next turn and the picker read.

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { ProviderRuntimeEvent } from "../../../src/lib/contracts/providers/provider-runtime-event.js";
import { createProjectEventSink } from "../../../src/lib/provider/project-event-sink.js";

const modeChanged: ProviderRuntimeEvent = {
	eventId: "evt_acceptEdits",
	sessionId: "ses-1",
	type: "session.permission_mode_changed",
	data: { sessionId: "ses-1", mode: "acceptEdits" },
	metadata: {},
	providerId: "claude",
	providerRefs: {},
	rawSource: { kind: "test.provider-runtime" },
	createdAt: Date.now(),
};

describe("createProjectEventSink — SDK-reported permission mode", () => {
	it("hands the change to ingestion", async () => {
		const ingest = vi.fn(() => Effect.succeed(1));
		const sink = createProjectEventSink({
			sessionId: "ses-1",
			ingestion: { ingest },
		});

		await Effect.runPromise(sink.push(modeChanged));

		expect(ingest).toHaveBeenCalledWith(modeChanged);
	});
});
