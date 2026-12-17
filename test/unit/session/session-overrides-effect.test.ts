// Tests for the Effect-native SessionOverrides replacement using
// Ref<OverridesState>.

import { describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { expect } from "vitest";
import {
	getDefaultAgent,
	getDefaultContextWindow,
	getDefaultModel,
	getDefaultPermissionMode,
	getDefaultVariant,
	makeOverridesStateLive,
	OverridesStateTag,
	sessionAgent,
	setDefaultAgent,
	setDefaultContextWindow,
	setDefaultModel,
	setDefaultPermissionMode,
	setDefaultVariant,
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

	it.effect('the default permission mode is "ask" until it is set', () =>
		Effect.gen(function* () {
			expect(yield* getDefaultPermissionMode()).toBe("ask");
			yield* setDefaultPermissionMode("auto");
			expect(yield* getDefaultPermissionMode()).toBe("auto");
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

	it.effect("Layer.fresh provides isolated state per test", () =>
		Effect.gen(function* () {
			const ref = yield* OverridesStateTag;
			const state = yield* Ref.get(ref);
			expect(state.defaultModel).toBeUndefined();
			expect(state.defaultVariant).toBe("");
			expect(state.defaultPermissionMode).toBe("ask");
		}).pipe(Effect.provide(Layer.fresh(makeOverridesStateLive()))),
	);
});
