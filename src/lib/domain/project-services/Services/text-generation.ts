import { Effect, Option, Ref } from "effect";
import type { Account } from "../../../contracts/account.js";
import {
	BUILTIN_TEXT_GENERATION,
	type TextGenerationSelection,
	type TextGenerationSetting,
} from "../../../contracts/text-generation.js";
import { loadGlobalSettings } from "../../../daemon/global-settings.js";
import { ProviderRegistryTag } from "../../../provider/provider-registry.js";
import {
	resolveTextGeneration,
	resolveTextGenerationAccount,
} from "../../../provider/text-generation.js";
import { catalogFromProviderList } from "../../../provider/turn-settings.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { ProjectSettingsTag } from "./project-settings.js";
import { ConfigTag, LoggerTag } from "./services.js";

const LOG_LABEL = {
	titleGeneration: "SESSION_TITLE_GENERATION",
	summaryGeneration: "SUMMARY_GENERATION",
} as const satisfies Record<TextGenerationSetting, string>;

const fallbackWarning = (
	setting: TextGenerationSetting,
	sessionId: string,
	{ account: ref, providerId, modelId }: TextGenerationSelection,
	account: Account | undefined,
	problem: string | undefined,
) =>
	`${LOG_LABEL[setting]}_FALLBACK sessionId=${sessionId} harness=${account?.driver ?? providerId} account=${ref._tag === "Id" ? ref.id : ref.driver} model=${providerId}/${modelId} reason=${problem}`;

/** Background text from the account, model and effort the user picked for one
 *  setting. A pick that is gone falls back to the built-in one, with a warning. */
export const makeTextGenerator = (setting: TextGenerationSetting) =>
	Effect.gen(function* () {
		const accounts = yield* AccountDirectory;
		const providers = yield* ProviderRegistryTag;
		const config = yield* ConfigTag;
		const log = yield* LoggerTag;
		const projectSettings = yield* Effect.serviceOption(ProjectSettingsTag);
		const builtin = BUILTIN_TEXT_GENERATION[setting];

		const selected = Effect.sync(
			(): TextGenerationSelection =>
				loadGlobalSettings(config.configDir)[setting] ?? builtin,
		);

		/** The selection that will really run, and the account it runs on. */
		const resolve = (selection: TextGenerationSelection, sessionId: string) =>
			Effect.gen(function* () {
				const account = yield* resolveTextGenerationAccount(
					selection,
					accounts,
				);
				const facts = Option.isSome(projectSettings)
					? yield* Ref.get(projectSettings.value.live)
					: undefined;
				const { status, problem } = resolveTextGeneration(
					selection,
					account,
					({ id }) => {
						const catalog = facts?.[`providerModels:${id}`];
						return catalog && catalogFromProviderList(catalog.providers);
					},
				);
				if (status !== "missing" && status !== "invalid")
					return { pick: selection, account };
				log.warn(
					fallbackWarning(setting, sessionId, selection, account, problem),
				);
				return {
					pick: builtin,
					account: yield* resolveTextGenerationAccount(builtin, accounts),
				};
			});

		const generate = (
			{
				pick,
				account,
			}: { pick: TextGenerationSelection; account: Account | undefined },
			input: { readonly instructions: string; readonly prompt: string },
		) =>
			Effect.gen(function* () {
				if (!account)
					return yield* Effect.fail(
						new Error("The selected account does not exist"),
					);
				const provider = yield* providers.getInstanceEffect(account.driver);
				return yield* provider.generateTextEffect({
					account,
					model: { providerId: pick.providerId, modelId: pick.modelId },
					effort: pick.effort,
					...input,
				});
			});

		return { selected, resolve, generate };
	});
