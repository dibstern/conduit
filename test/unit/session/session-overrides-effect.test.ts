// Tests for the Effect-native SessionOverrides replacement using
// Ref<OverridesState>.

import { describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { expect } from "vitest";
import {
	clearSession,
	getDefaultAgent,
	getDefaultContextWindow,
	getDefaultModel,
	getDefaultPermissionMode,
	getDefaultVariant,
	getPermissionMode,
	makeOverridesStateLive,
	OverridesStateTag,
	sessionAgent,
	setDefaultAgent,
	setDefaultContextWindow,
	setDefaultModel,
	setDefaultPermissionMode,
	setDefaultVariant,
	setPermissionMode,
} from "../../../src/lib/domain/project-services/Services/session-overrides-state.js";

describe("SessionOverrides Effect", () => {
	it.effect("a session's own agent wins over the default agent", () =>
		Effect.gen(function* () {
			expect(yield* sessionAgent(undefined)).toBeUndefined();
			yield* setDefaultAgent("plan");

			expect(yield* getDefaultAgent()).toBe("plan");
			expect(yield* sessionAgent({ agent: "build" })).toBe("build");
			expect(yield* sessionAgent({ agent: "" })).toBe("plan");
			expect(yield* sessionAgent({ agent: null })).toBe("plan");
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

	it.effect("clearSession is safe for unknown session", () =>
		Effect.gen(function* () {
			yield* clearSession("unknown"); // should not throw
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);

	it.effect("clearSession does not affect other sessions", () =>
		Effect.gen(function* () {
			yield* setPermissionMode("sess-1", "full");
			yield* setPermissionMode("sess-2", "acceptEdits");
			yield* clearSession("sess-1");
			expect(yield* getPermissionMode("sess-2")).toBe("acceptEdits");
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
