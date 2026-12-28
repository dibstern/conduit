// @vitest-environment jsdom
// Tab A switches the model to X; tab B then switches it to Y. Tab A's read
// for Y is issued before A's own acknowledgement lands. A must end on Y, the
// server's value, without flickering back to the model it had before X.
// The read after an acknowledgement is the catalog refresh every switch runs.
// Replies can also land out of click order (conduit-test-zg25u). Ways that could fail:
// a late reply replaces a newer confirmed value, or hides beneath a newer click and shows when
// that click is refused; or dropping it leaves a click nothing settles.
import { beforeEach, describe, expect, it } from "vitest";
import {
	applyGetModelsResponse,
	chooseModel,
	chooseVariant,
	clearDiscoveryState,
	discoveryState,
	followModelsRead,
	followSessionPickChange,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import type { GetModelsResponse } from "../../../src/lib/frontend/transport/ws-rpc.js";

function models(model: string, variant = ""): GetModelsResponse {
	return {
		projectSlug: "project-a",
		instanceId: "claude",
		providers: [],
		active: { model, provider: "claude" },
		variant: { variant, variants: ["low", "high", "max"] },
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

	// A model switch's reply carries the effort the server saved with it.
	const lateModelReply = () => {
		const model = chooseModel({ modelId: "x", providerId: "claude" });
		const acknowledgeModel = followSessionPickChange("session-1", model);
		const effort = chooseVariant("high");
		followSessionPickChange("session-1", effort)({ variant: "high" });
		followModelsRead("session-1")(models("x", "high"));
		expect(discoveryState.currentVariant).toBe("high");
		return () => acknowledgeModel({ modelId: "x", variant: "low" });
	};

	it("keeps a newer confirmed value when an older click's reply lands late", () => {
		lateModelReply()();
		expect(discoveryState.currentVariant).toBe("high");
		expect(discoveryState.currentModelId).toBe("x");
	});

	it("goes back to the newest confirmed value when a click after it is refused", () => {
		const reply = lateModelReply();
		const undo = chooseVariant("max");
		reply();
		expect(discoveryState.currentVariant).toBe("max");
		undo();
		expect(discoveryState.currentVariant).toBe("high");
	});

	it("settles an older click whose own reply lands after a newer one's", () => {
		const effort = chooseVariant("high");
		const acknowledgeEffort = followSessionPickChange("session-1", effort);
		const model = chooseModel({ modelId: "x", providerId: "claude" });
		followSessionPickChange(
			"session-1",
			model,
		)({ modelId: "x", variant: "low" });
		acknowledgeEffort({ variant: "high" });
		followModelsRead("session-1")(models("x", "low"));
		expect(discoveryState.currentVariant).toBe("low");
	});
});
