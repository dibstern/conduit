import { Effect } from "effect";
import type { Account } from "../../../contracts/account.js";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { formatErrorDetail } from "../../../errors.js";
import {
	type Harness,
	modelParameterChoices,
} from "../../../provider/turn-settings.js";
import type {
	ContextWindowOption,
	ModelInfo,
} from "../../../provider/types.js";
import type { ProviderInfo } from "../../../shared-types.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import {
	ProjectSettingsTag,
	publishProjectSetting,
	refreshModelSettings,
} from "./project-settings.js";
import {
	LoggerTag,
	OpenCodeModelServiceTag,
	OrchestrationEngineTag,
} from "./services.js";

export const cloneContextWindowOptions = (
	options:
		| readonly {
				readonly value: string;
				readonly label: string;
				readonly isDefault?: boolean | undefined;
		  }[]
		| undefined,
): ContextWindowOption[] | undefined =>
	options?.map((option) =>
		option.isDefault == null
			? { value: option.value, label: option.label }
			: {
					value: option.value,
					label: option.label,
					isDefault: option.isDefault,
				},
	);

const DISCOVERY_PROVIDER_NAMES: Partial<Record<Harness, string>> = {
	claude: "Anthropic - claude",
	cursor: "Cursor",
};

/** A model's context-window and routing choices, each only when it offers some. */
const choiceLists = (model: ModelInfo) => ({
	...(model.contextWindowOptions?.length
		? {
				contextWindowOptions:
					cloneContextWindowOptions(model.contextWindowOptions) ?? [],
			}
		: {}),
	...(model.routingOptions?.length
		? { routingOptions: cloneContextWindowOptions(model.routingOptions) ?? [] }
		: {}),
});

const catalogModel = (model: ModelInfo, driver: Harness) => {
	const efforts = modelParameterChoices(model).offered();
	return {
		id: model.id,
		name: model.name,
		provider: driver,
		...(efforts.length > 0 ? { variants: [...efforts] } : {}),
		...(model.parameters ? { parameters: model.parameters } : {}),
		...(model.limit ? { limit: { ...model.limit } } : {}),
		...choiceLists(model),
	};
};

/** One account's catalog as the browser's model picker shows it. */
export const providerFromCatalog = (
	models: readonly ModelInfo[],
	driver: Harness,
): ProviderInfo => ({
	id: driver,
	name: DISCOVERY_PROVIDER_NAMES[driver] ?? driver,
	configured: true,
	models: models
		.map((model) => catalogModel(model, driver))
		.sort((a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
		),
});

export const publishDiscoveredModels = (
	models: readonly ModelInfo[],
	account: Pick<Account, "id" | "driver">,
) =>
	Effect.gen(function* () {
		const projectSettings = yield* Effect.serviceOption(ProjectSettingsTag);
		if (projectSettings._tag === "None") return;
		const provider = providerFromCatalog(models, account.driver);
		yield* publishProjectSetting({
			_tag: "providerModels",
			accountId: account.id,
			providers: models.length > 0 ? [provider] : [],
		}).pipe(Effect.provideService(ProjectSettingsTag, projectSettings.value));
		yield* refreshModelSettings;
	});

/** Asks the account's provider for its catalog and publishes it; a failure publishes none. */
const discoveredModels = (account: Account) =>
	Effect.gen(function* () {
		const capsResult = yield* Effect.result(
			(yield* OrchestrationEngineTag).dispatchEffect({
				type: "discover",
				providerId: account.id,
				account,
			}),
		);
		if (capsResult._tag === "Failure") {
			yield* publishDiscoveredModels([], account);
			(yield* LoggerTag).warn(
				`Failed to fetch ${account.driver} model catalog: ${formatErrorDetail(capsResult.failure)}`,
			);
			return [] as ModelInfo[];
		}
		const models = capsResult.success.models;
		yield* publishDiscoveredModels(models, account);
		return models;
	});

/** Lists the OpenCode account's providers and flattens their models. */
const openCodeModels = (
	account: Account,
	options: { readonly startIfStopped?: boolean } | undefined,
) =>
	Effect.gen(function* () {
		const modelService = yield* Effect.serviceOption(OpenCodeModelServiceTag);
		if (modelService._tag === "None") return [] as ModelInfo[];
		const provListResult = yield* Effect.result(
			modelService.value.listProviders({ ...options, instanceId: account.id }),
		);
		if (provListResult._tag === "Failure") {
			(yield* LoggerTag).warn(
				`Failed to fetch OpenCode model catalog: ${formatErrorDetail(provListResult.failure)}`,
			);
			return yield* Effect.fail(provListResult.failure);
		}
		yield* refreshModelSettings;
		return provListResult.success.providers.flatMap((provider) =>
			(provider.models ?? []).map((model) => ({
				...model,
				name: model.name || model.id,
				providerId: provider.id || provider.name || "",
			})),
		);
	});

/** Catalog discovery for interactive picks; turn dispatch uses cached catalogs. */
export const loadModelCatalog = (
	harness: Harness,
	instanceId?: string,
	options?: { readonly startIfStopped?: boolean },
) =>
	Effect.gen(function* () {
		const account = yield* (yield* AccountDirectory).resolve(
			instanceId === undefined
				? { _tag: "DriverDefault", driver: harness }
				: { _tag: "Id", id: instanceId },
		);
		if (account.driver !== harness) return [] as ModelInfo[];
		return yield* PROVIDER_DRIVERS[harness].catalogSource === "discovery"
			? discoveredModels(account)
			: openCodeModels(account, options);
	});
