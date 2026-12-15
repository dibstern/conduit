// Tests for the Effect-native SessionOverrides replacement using
// Ref<OverridesState>.

import { describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { expect } from "vitest";
import {
	clearAgent,
	clearSession,
	getAgent,
	getContextWindow,
	getDefaultAgent,
	getDefaultContextWindow,
	getDefaultModel,
	getDefaultPermissionMode,
	getDefaultVariant,
	getModel,
	getOverrides,
	getPermissionMode,
	getVariant,
	makeOverridesStateLive,
	OverridesStateTag,
	setAgent,
	setContextWindow,
	setDefaultAgent,
	setDefaultContextWindow,
	setDefaultModel,
	setDefaultPermissionMode,
	setDefaultVariant,
	setModel,
	setPermissionMode,
	setVariant,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";

describe("SessionOverrides Effect", () => {
	it.effect("setModel stores the session model", () =>
		Effect.gen(function* () {
			yield* setModel("sess-1", {
				providerID: "anthropic",
				modelID: "claude-4",
			});
			const model = yield* getModel("sess-1");

			expect(model).toEqual({
				providerID: "anthropic",
				modelID: "claude-4",
			});
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("getModel returns only the session model", () =>
		Effect.gen(function* () {
			yield* setDefaultModel({
				providerID: "anthropic",
				modelID: "claude-4",
			});

			expect(yield* getModel("sess-1")).toBeUndefined();

			// Per-session model takes priority
			yield* setModel("sess-1", {
				providerID: "openai",
				modelID: "gpt-5",
			});
			expect((yield* getModel("sess-1"))?.modelID).toBe("gpt-5");

			expect(yield* getModel("sess-2")).toBeUndefined();
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect(
		"getModel returns undefined when no default and no per-session",
		() =>
			Effect.gen(function* () {
				const model = yield* getModel("unknown");
				expect(model).toBeUndefined();
			}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setAgent/getAgent stores and retrieves agent", () =>
		Effect.gen(function* () {
			yield* setAgent("sess-1", "code");
			expect(yield* getAgent("sess-1")).toBe("code");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("different sessions have independent agents", () =>
		Effect.gen(function* () {
			yield* setAgent("sess-1", "code");
			yield* setAgent("sess-2", "plan");
			expect(yield* getAgent("sess-1")).toBe("code");
			expect(yield* getAgent("sess-2")).toBe("plan");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("getAgent returns undefined for unknown session", () =>
		Effect.gen(function* () {
			expect(yield* getAgent("unknown")).toBeUndefined();
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("getAgent falls back to the default agent", () =>
		Effect.gen(function* () {
			yield* setDefaultAgent("plan");

			expect(yield* getDefaultAgent()).toBe("plan");
			expect(yield* getAgent("sess-1")).toBe("plan");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("per-session agent overrides the default agent", () =>
		Effect.gen(function* () {
			yield* setDefaultAgent("plan");
			yield* setAgent("sess-1", "build");

			expect(yield* getAgent("sess-1")).toBe("build");
			expect(yield* getAgent("sess-2")).toBe("plan");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearAgent removes agent without clearing other overrides", () =>
		Effect.gen(function* () {
			yield* setAgent("sess-1", "plan");
			yield* setModel("sess-1", {
				providerID: "claude",
				modelID: "claude-sonnet-4-7",
			});

			yield* clearAgent("sess-1");

			expect(yield* getAgent("sess-1")).toBeUndefined();
			expect(yield* getModel("sess-1")).toEqual({
				providerID: "claude",
				modelID: "claude-sonnet-4-7",
			});
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setVariant/getVariant reads only the session effort", () =>
		Effect.gen(function* () {
			yield* setDefaultVariant("low");

			expect(yield* getVariant("sess-1")).toBe("");

			// Per-session takes precedence
			yield* setVariant("sess-1", "max");
			expect(yield* getVariant("sess-1")).toBe("max");

			expect(yield* getVariant("sess-2")).toBe("");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("getVariant returns empty string by default", () =>
		Effect.gen(function* () {
			expect(yield* getVariant("sess-1")).toBe("");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setting empty string clears variant", () =>
		Effect.gen(function* () {
			yield* setVariant("sess-1", "high");
			yield* setVariant("sess-1", "");
			expect(yield* getVariant("sess-1")).toBe("");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect('getPermissionMode defaults to "ask" for an unknown session', () =>
		Effect.gen(function* () {
			expect(yield* getPermissionMode("unknown")).toBe("ask");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect(
		"getPermissionMode uses the configured default unless the session chose a mode",
		() =>
			Effect.gen(function* () {
				yield* setDefaultPermissionMode("auto");

				expect(yield* getDefaultPermissionMode()).toBe("auto");
				expect(yield* getPermissionMode("sess-1")).toBe("auto");

				yield* setPermissionMode("sess-1", "full");
				expect(yield* getPermissionMode("sess-1")).toBe("full");
				expect(yield* getPermissionMode("sess-2")).toBe("auto");
			}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setPermissionMode stores the mode", () =>
		Effect.gen(function* () {
			yield* setPermissionMode("sess-1", "full");
			expect(yield* getPermissionMode("sess-1")).toBe("full");

			yield* setPermissionMode("sess-1", "acceptEdits");
			expect(yield* getPermissionMode("sess-1")).toBe("acceptEdits");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setPermissionMode preserves other overrides", () =>
		Effect.gen(function* () {
			yield* setVariant("sess-1", "high");
			yield* setModel("sess-1", {
				providerID: "anthropic",
				modelID: "claude-4",
			});
			yield* setPermissionMode("sess-1", "full");

			expect(yield* getOverrides("sess-1")).toMatchObject({
				variant: "high",
				model: { providerID: "anthropic", modelID: "claude-4" },
				permissionMode: "full",
			});
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect('setPermissionMode("ask") returns flow to ask', () =>
		Effect.gen(function* () {
			yield* setPermissionMode("sess-1", "full");
			yield* setPermissionMode("sess-1", "ask");
			expect(yield* getPermissionMode("sess-1")).toBe("ask");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect('clearSession resets mode to "ask"', () =>
		Effect.gen(function* () {
			yield* setPermissionMode("sess-1", "full");
			yield* clearSession("sess-1");
			expect(yield* getPermissionMode("sess-1")).toBe("ask");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect(
		"setContextWindow/getContextWindow reads only the session window",
		() =>
			Effect.gen(function* () {
				yield* setDefaultContextWindow("200k");

				expect(yield* getContextWindow("sess-1")).toBe("");

				// Per-session takes precedence
				yield* setContextWindow("sess-1", "1m");
				expect(yield* getContextWindow("sess-1")).toBe("1m");

				expect(yield* getContextWindow("sess-2")).toBe("");
			}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("getContextWindow returns empty string by default", () =>
		Effect.gen(function* () {
			expect(yield* getContextWindow("sess-1")).toBe("");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect(
		"default getters expose global model, variant, and context window",
		() =>
			Effect.gen(function* () {
				yield* setDefaultModel({
					providerID: "claude",
					modelID: "claude-sonnet-4-7",
				});
				yield* setDefaultVariant("high");
				yield* setDefaultContextWindow("1m");

				const defaultModel = yield* getDefaultModel();
				const defaultVariant = yield* getDefaultVariant();
				const defaultContextWindow = yield* getDefaultContextWindow();
				expect(defaultModel).toEqual({
					providerID: "claude",
					modelID: "claude-sonnet-4-7",
				});
				expect(defaultVariant).toBe("high");
				expect(defaultContextWindow).toBe("1m");
			}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("setting empty string clears context window", () =>
		Effect.gen(function* () {
			yield* setContextWindow("sess-1", "1m");
			yield* setContextWindow("sess-1", "");
			expect(yield* getContextWindow("sess-1")).toBe("");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearSession removes all overrides", () =>
		Effect.gen(function* () {
			yield* setAgent("sess-1", "code");
			yield* setModel("sess-1", {
				providerID: "anthropic",
				modelID: "claude-4",
			});

			yield* clearSession("sess-1");

			expect(yield* getAgent("sess-1")).toBeUndefined();
			expect(yield* getModel("sess-1")).toBeUndefined();
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearSession does not inherit defaultModel", () =>
		Effect.gen(function* () {
			yield* setDefaultModel({
				providerID: "anthropic",
				modelID: "claude-4",
			});
			yield* setModel("sess-1", {
				providerID: "openai",
				modelID: "gpt-5",
			});
			yield* clearSession("sess-1");
			expect(yield* getModel("sess-1")).toBeUndefined();
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearSession is safe for unknown session", () =>
		Effect.gen(function* () {
			yield* clearSession("unknown"); // should not throw
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearSession does not affect other sessions", () =>
		Effect.gen(function* () {
			yield* setModel("sess-1", {
				providerID: "anthropic",
				modelID: "claude-4",
			});
			yield* setModel("sess-2", {
				providerID: "openai",
				modelID: "gpt-5",
			});
			yield* clearSession("sess-1");
			expect((yield* getModel("sess-2"))?.modelID).toBe("gpt-5");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("Layer.fresh provides isolated state per test", () =>
		Effect.gen(function* () {
			const ref = yield* OverridesStateTag;
			const state = yield* Ref.get(ref);
			expect(state.sessions.size).toBe(0);
			expect(state.defaultModel).toBeUndefined();
			expect(state.defaultVariant).toBe("");
			expect(state.defaultPermissionMode).toBe("ask");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);
});
