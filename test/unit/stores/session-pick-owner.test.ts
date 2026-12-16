// @vitest-environment jsdom
// Tab A switches the model to X; tab B then switches it to Y. Tab A's read
// for Y is issued before A's own acknowledgement lands. A must end on Y, the
// server's value, without flickering back to the model it had before X.
// The read after an acknowledgement is the catalog refresh every switch runs.
import { beforeEach, describe, expect, it } from "vitest";
import {
	applyGetModelsResponse,
	chooseModel,
	clearDiscoveryState,
	discoveryState,
	followModelsRead,
	followSessionPickChange,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import type { GetModelsResponse } from "../../../src/lib/frontend/transport/ws-rpc.js";

function models(model: string): GetModelsResponse {
	return {
		projectSlug: "project-a",
		instanceId: "claude",
		providers: [],
		active: { model, provider: "claude" },
	};
}

beforeEach(() => {
	clearDiscoveryState();
	openSessionForSetup("session-1", "project-a");
	applyGetModelsResponse(models("before"), "session-1");
});

describe("a session's model pick has one writer", () => {
	it("shows another tab's later change that a read carried before the ack", () => {
		const undo = chooseModel({ modelId: "x", providerId: "claude" });
		const acknowledge = followSessionPickChange("session-1", undo);
		expect(discoveryState.currentModelId).toBe("x");

		const rowRead = followModelsRead("session-1");
		acknowledge({ modelId: "x" });
		const refresh = followModelsRead("session-1");
		rowRead(models("y"));
		refresh(models("y"));

		expect(discoveryState.currentModelId).toBe("y");
	});

	it("keeps the acknowledged click until a read issued after it lands", () => {
		const undo = chooseModel({ modelId: "x", providerId: "claude" });
		const acknowledge = followSessionPickChange("session-1", undo);
		const staleRead = followModelsRead("session-1");
		acknowledge({ modelId: "x" });
		staleRead(models("before"));
		expect(discoveryState.currentModelId).toBe("x");

		followModelsRead("session-1")(models("x"));
		expect(discoveryState.currentModelId).toBe("x");
		// The click has settled, so the next read is shown as it is.
		followModelsRead("session-1")(models("z"));
		expect(discoveryState.currentModelId).toBe("z");
	});
});
