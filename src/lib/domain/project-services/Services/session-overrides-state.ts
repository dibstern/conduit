// Session Overrides State (Effect)
// Effect-native replacement for the imperative SessionOverrides class.
// Uses Ref<OverridesState> for atomic state.
//
// Pattern (mirrors SessionManagerState):
//   OverridesStateTag → Ref.Ref<OverridesState>
//   makeOverridesStateLive() → Layer providing the Tag
//   Pure functions: setDefaultModel, getPermissionMode, etc.
//
// A session's model, effort, context window and agent live on the session row
// (session-model-settings.ts); only their global defaults are kept here.
//
// Uses native Map (not HashMap). Documented exception per conventions.

import { Context, Effect, Layer, MutableRef, Ref } from "effect";
import {
	type GlobalSettings,
	parseDefaultModel,
} from "../../../daemon/global-settings.js";
import { guardCurrentWrite } from "../../../persistence/effect/commit-and-signal.js";
import type { SessionRow } from "../../../persistence/read-model-types.js";
import type { SessionPermissionMode } from "../../../shared-types.js";
import { ConfigTag } from "./services.js";

export interface ModelOverride {
	providerID: string;
	modelID: string;
}

export interface SessionState {
	permissionMode?: SessionPermissionMode;
	permissionModeChanges?: number;
}

export interface OverridesState {
	sessions: Map<string, SessionState & { readonly projectId?: string }>;
	defaultModel: ModelOverride | undefined;
	nativeDefaultModels: Map<string, ModelOverride>;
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
				sessions: new Map(),
				defaultModel,
				nativeDefaultModels: new Map(),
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

/** Session entries keep their owner even when updated outside a project context. */
const updateSession = (
	sessionId: string,
	update: (entry: SessionState) => SessionState,
) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const config = yield* Effect.serviceOption(ConfigTag);
		yield* guardCurrentWrite(() =>
			MutableRef.update(ref.ref, (state) => {
				const entry = state.sessions.get(sessionId) ?? {};
				const sessions = new Map(state.sessions);
				sessions.set(sessionId, {
					...update(entry),
					...(entry.projectId === undefined && config._tag === "Some"
						? { projectId: config.value.slug }
						: {}),
				});
				return { ...state, sessions };
			}),
		);
	});

/** Set the global default model. */
export const setDefaultModel = (model: ModelOverride) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (s) => ({ ...s, defaultModel: model }));
	});

/** Get the global default model. */
export const getDefaultModel = () =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		const config = yield* Effect.serviceOption(ConfigTag);
		return (
			state.defaultModel ??
			(config._tag === "Some"
				? state.nativeDefaultModels.get(config.value.slug)
				: undefined)
		);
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

/** Set the approval mode for a session. */
export const setPermissionMode = (
	sessionId: string,
	mode: SessionPermissionMode,
) =>
	updateSession(sessionId, (entry) => ({
		...entry,
		permissionMode: mode,
		permissionModeChanges:
			(entry.permissionModeChanges ?? 0) +
			(entry.permissionMode === mode ? 0 : 1),
	}));

/**
 * The session's permission mode and how often it changed, as one key: an
 * answer given under it holds only while the key stays the same, so a change
 * and back still ends it.
 */
export const permissionModeKey = (
	sessionId: string,
): Effect.Effect<string, never, OverridesStateTag> =>
	Effect.gen(function* () {
		const state = yield* Ref.get(yield* OverridesStateTag);
		const entry = state.sessions.get(sessionId);
		return `${entry?.permissionMode ?? state.defaultPermissionMode}:${entry?.permissionModeChanges ?? 0}`;
	});

/**
 * Get the approval mode for a session. A session that has never chosen a mode
 * uses the configured default, which is "ask" until it is set.
 */
export const getPermissionMode = (
	sessionId: string,
): Effect.Effect<SessionPermissionMode, never, OverridesStateTag> =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		return (
			state.sessions.get(sessionId)?.permissionMode ??
			state.defaultPermissionMode
		);
	});

/** Clear all overrides for a specific session. */
export const clearSession = (sessionId: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (state) => {
			const sessions = new Map(state.sessions);
			sessions.delete(sessionId);
			return { ...state, sessions };
		});
	});

/** Permanent removal clears project state; a reopen never calls this. */
export const clearProject = (projectId: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		yield* Ref.update(ref, (state) => {
			const sessions = new Map(state.sessions);
			for (const [id, entry] of sessions)
				if (entry.projectId === projectId) sessions.delete(id);
			const nativeDefaultModels = new Map(state.nativeDefaultModels);
			nativeDefaultModels.delete(projectId);
			return { ...state, sessions, nativeDefaultModels };
		});
	});

/** Get raw session state (for tests). */
export const getOverrides = (sessionId: string) =>
	Effect.gen(function* () {
		const ref = yield* OverridesStateTag;
		const state = yield* Ref.get(ref);
		const entry = state.sessions.get(sessionId);
		if (!entry) return undefined;
		const { projectId: _, ...overrides } = entry;
		return overrides;
	});
