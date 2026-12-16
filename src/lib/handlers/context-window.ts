import { Effect, Result } from "effect";
import { LoggerTag } from "../domain/project-services/Services/services.js";
import { selectSessionSetting } from "../domain/project-services/Services/session-model-settings.js";
import { sessionModel } from "../domain/project-services/Services/session-overrides-state.js";
import { ReadQueryEffectTag } from "../persistence/effect/read-query-effect.js";
import {
	findCatalogModel,
	harnessForModelProvider,
	offeredOptions,
	resolveTurnSettings,
} from "../provider/turn-settings.js";
import { applyLiveSessionSettings, loadModelCatalog } from "./model.js";

export interface SwitchContextWindowInput {
	readonly clientId: string;
	readonly sessionId: string;
	readonly contextWindow: string;
}

export const switchContextWindowForSession = (
	input: SwitchContextWindowInput,
) =>
	Effect.gen(function* () {
		const log = yield* LoggerTag;

		const sessionId = input.sessionId;
		const row = yield* (yield* ReadQueryEffectTag).getSession(sessionId);
		const activeModel = sessionModel(row);
		const harness = harnessForModelProvider(activeModel?.providerID ?? "");
		const catalog = yield* loadModelCatalog(harness, row?.provider ?? harness);
		const resolved = resolveTurnSettings(
			{
				harness,
				model: {
					providerId: activeModel?.providerID ?? "",
					modelId: activeModel?.modelID ?? "",
				},
				effort: "",
				contextWindow: input.contextWindow,
			},
			catalog,
		);
		if (Result.isFailure(resolved)) return yield* resolved.failure;
		const model = findCatalogModel(harness, resolved.success.model, catalog);
		const options = model ? [...offeredOptions(model).contextWindows] : [];
		const contextWindow = resolved.success.contextWindow;
		yield* selectSessionSetting("session.context_window_changed", {
			sessionId,
			contextWindow,
		});
		yield* applyLiveSessionSettings(sessionId);

		log.info(
			`client=${input.clientId} session=${sessionId ?? "?"} Switched context window to: ${contextWindow || "default"}`,
		);
		return { contextWindow, options };
	});
