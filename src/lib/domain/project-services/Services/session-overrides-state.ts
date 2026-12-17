// Session Overrides State (Effect)
// Effect-native replacement for the imperative SessionOverrides class.
// Uses Ref<OverridesState> for atomic state.
//
// Pattern (mirrors SessionManagerState):
//   OverridesStateTag → Ref.Ref<OverridesState>
//   makeOverridesStateLive() → Layer providing the Tag
//   Pure functions: setDefaultModel, getDefaultPermissionMode, etc.
//
// A session's model, effort, context window, agent and permission mode live on
// the session row; only their global defaults are kept here.
//
// Uses native Map (not HashMap). Documented exception per conventions.

import { Context, Effect, Layer, Option, Ref } from "effect";
import {
	type GlobalSettings,
	parseDefaultModel,
} from "../../../daemon/global-settings.js";
import type { SessionRow } from "../../../persistence/read-model-types.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { OpenCodeModelServiceTag } from "./services.js";

export interface ModelOverride {
	providerID: string;
	modelID: string;
}

export interface OverridesState {
	defaultModel: ModelOverride | undefined;
	defaultAgent: string | undefined;
	defaultVariant: string;
	defaultPermissionMode: SessionPermissionMode;
	defaultContextWindow: string;
}

export class OverridesStateTag extends Context.Service<
	OverridesStateTag,
	Ref.Ref<OverridesState>
>()("OverridesState") {}

export const makeOverridesStateLive = (
	settings: GlobalSettings = {},
): Layer.Layer<OverridesStateTag> =>
	Layer.effect(
		OverridesStateTag,
		Effect.gen(function* () {
			const defaultModel = parseDefaultModel(settings.defaultModel);
			return yield* Ref.make<OverridesState>({
				defaultModel,
				defaultAgent: undefined,
				defaultVariant:
					defaultModel && settings.defaultModel
						? (settings.defaultVariants?.[settings.defaultModel] ?? "")
						: "",
				defaultPermissionMode: settings.defaultPermissionMode ?? "ask",
				defaultContextWindow: "",
			});
		}),
	);

/** Set the global default model. */
export const setDefaultModel = (model: ModelOverride) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({ ...s, defaultModel: model }));
	});

/** OpenCode's own default, as the default instance's catalog last reported it. */
export const nativeDefaultModel = Effect.gen(function* () {
	const models = yield* Effect.serviceOption(OpenCodeModelServiceTag);
	if (Option.isNone(models)) return undefined;
	const catalog = yield* models.value.cachedProviders();
	return parseDefaultModel(Option.getOrUndefined(catalog)?.nativeDefaultModel);
});

/** The global default model, else OpenCode's native default. */
export const getDefaultModel = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return state.defaultModel ?? (yield* nativeDefaultModel);
	});

/** Set the global default agent. */
export const setDefaultAgent = (agent: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({ ...s, defaultAgent: agent }));
	});

/** Get the global default agent. */
export const getDefaultAgent = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return state.defaultAgent;
	});

/** The model a session picked, from its row. */
export const sessionModel = (
	row: Pick<SessionRow, "model_id" | "model_provider"> | undefined,
): ModelOverride | undefined =>
	row?.model_id && row.model_provider
		? { modelID: row.model_id, providerID: row.model_provider }
		: undefined;

/** The agent a session runs: its own pick on the row, else the default agent. */
export const sessionAgent = (row: Pick<SessionRow, "agent"> | undefined) =>
	Effect.map(getDefaultAgent(), (defaultAgent) => row?.agent || defaultAgent);

/** Set the global default variant. */
export const setDefaultVariant = (variant: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({ ...s, defaultVariant: variant }));
	});

/** Get the global default variant. */
export const getDefaultVariant = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return state.defaultVariant;
	});

/** Set the global default permission mode. */
export const setDefaultPermissionMode = (mode: SessionPermissionMode) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({ ...s, defaultPermissionMode: mode }));
	});

/** Get the global default permission mode. */
export const getDefaultPermissionMode = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return state.defaultPermissionMode;
	});

/** Set the global default context window. */
export const setDefaultContextWindow = (contextWindow: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({
			...s,
			defaultContextWindow: contextWindow,
		}));
	});

/** Get the global default context window. */
export const getDefaultContextWindow = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return state.defaultContextWindow;
	});
