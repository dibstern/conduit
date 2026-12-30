// Project Settings Subscription (conduit-test-ni8.12)
// Project-global settings a tab must hear about when someone else changes them:
// another tab, or the CLI over the same RPC contract.
//
// These are not in the read model — persisted defaults also live in global
// memory — so there is no version to resume from and no advance to follow.
// A writer reloads the persisted state before publishing, and every
// subscribe opens with a snapshot of the current facts. Subscribing before
// reading means a write that lands in between arrives twice, never zero
// times; each fact is a whole slot, so twice is harmless.

import {
	Context,
	Effect,
	FiberMap,
	Layer,
	Option,
	PubSub,
	Record,
	Ref,
	Result,
	Semaphore,
	Stream,
} from "effect";
import { PROVIDER_DRIVERS } from "../../../contracts/provider-instance.js";
import { DEFAULT_TERMINAL_KEYS } from "../../../contracts/terminal-keys.js";
import {
	BUILTIN_TEXT_GENERATION,
	type TextGenerationSetting,
	type TextGenerationState,
} from "../../../contracts/text-generation.js";
import type {
	GlobalProjectSetting,
	GlobalSettingTag,
	HarnessDefaultState,
	ProjectSetting,
	ProjectSettingsEnvelope,
} from "../../../contracts/ws-rpc.js";
import {
	type GlobalSettings,
	loadGlobalSettings,
	parseDefaultModel,
} from "../../../daemon/global-settings.js";
import {
	resolveTextGeneration,
	resolveTextGenerationAccount,
} from "../../../provider/text-generation.js";
import {
	catalogFromProviderList,
	type Harness,
	harnessDefaultPick,
	harnessForModelProvider,
	resolveTurnSettings,
} from "../../../provider/turn-settings.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import { ConfigTag, OpenCodeModelServiceTag } from "./services.js";
import {
	type ModelOverride,
	nativeDefaultModel,
	type OverridesState,
	OverridesStateTag,
} from "./session-overrides-state.js";

type ProjectSettingChange = Extract<
	ProjectSettingsEnvelope,
	{ readonly _tag: "upsert" }
>;

/** Facts the project observes rather than reads from config. */
type LiveProjectFact = Extract<
	ProjectSetting,
	{
		readonly _tag:
			| "clientCount"
			| "opencodeConnection"
			| "providerModels"
			| "harnessDefaults";
	}
>;
/** OpenCode connections are kept per instance. */
type LiveProjectFacts = {
	readonly clientCount?: Extract<LiveProjectFact, { _tag: "clientCount" }>;
	readonly [instance: `opencodeConnection:${string}`]: Extract<
		LiveProjectFact,
		{ _tag: "opencodeConnection" }
	>;
	readonly providerModels?: Extract<
		LiveProjectFact,
		{ _tag: "providerModels" }
	>;
	readonly [account: `providerModels:${string}`]: Extract<
		LiveProjectFact,
		{ _tag: "providerModels" }
	>;
	readonly harnessDefaults?: Extract<
		LiveProjectFact,
		{ _tag: "harnessDefaults" }
	>;
};
const isLiveFact = (setting: ProjectSetting): setting is LiveProjectFact =>
	setting._tag === "clientCount" ||
	setting._tag === "opencodeConnection" ||
	setting._tag === "providerModels" ||
	setting._tag === "harnessDefaults";

export interface ProjectSettings {
	readonly changes: PubSub.PubSub<ProjectSettingChange>;
	/** Keep an older read from publishing after a newer one on this project. */
	readonly globalSync: Semaphore.Semaphore;
	/** Share a pending Claude catalogue refresh for each account. */
	readonly modelDiscovery: FiberMap.FiberMap<string, void, never>;
	/**
	 * Open subscriptions: each tab holds one for its attached project.
	 * Read synchronously by daemon project listings.
	 */
	readonly browsers: {
		readonly count: () => number;
		readonly add: (delta: number) => Effect.Effect<number>;
	};
	/** Counts publications; it orders envelopes and is not a resume cursor. */
	readonly revision: Ref.Ref<number>;
	/** The latest of each live fact, which has no other home to read from. */
	readonly live: Ref.Ref<LiveProjectFacts>;
}

export class ProjectSettingsTag extends Context.Service<
	ProjectSettingsTag,
	ProjectSettings
>()("ProjectSettings") {}

export const ProjectSettingsLive: Layer.Layer<ProjectSettingsTag> =
	Layer.effect(
		ProjectSettingsTag,
		Effect.all({
			changes: PubSub.unbounded<ProjectSettingChange>(),
			globalSync: Semaphore.make(1),
			modelDiscovery: FiberMap.make<string, void, never>(),
			browsers: Effect.sync(() => {
				let count = 0;
				return {
					count: () => count,
					add: (delta: number) => Effect.sync(() => (count += delta)),
				};
			}),
			revision: Ref.make(0),
			live: Ref.make<LiveProjectFacts>({}),
		}),
	);

/** Tell every open subscriber about a setting that was just written. */
export const publishProjectSetting = (setting: ProjectSetting) =>
	Effect.gen(function* () {
		const { changes, revision, live } = yield* ProjectSettingsTag;
		if (isLiveFact(setting))
			yield* Ref.update(live, (facts) =>
				setting._tag === "opencodeConnection"
					? { ...facts, [`${setting._tag}:${setting.instanceId}`]: setting }
					: setting._tag === "providerModels" && setting.accountId !== undefined
						? { ...facts, [`${setting._tag}:${setting.accountId}`]: setting }
						: { ...facts, [setting._tag]: setting },
			);
		const sequence = yield* Ref.updateAndGet(revision, (n) => n + 1);
		yield* PubSub.publish(changes, {
			_tag: "upsert" as const,
			item: setting,
			sequence,
		});
	});

const readHarnessDefaults = Effect.gen(function* () {
	const config = yield* ConfigTag;
	const settings = loadGlobalSettings(config.configDir);
	const facts = yield* Ref.get((yield* ProjectSettingsTag).live);
	const modelService = yield* Effect.serviceOption(OpenCodeModelServiceTag);
	const openCode =
		modelService._tag === "Some"
			? yield* modelService.value.cachedProviders()
			: undefined;
	const openCodeCatalog =
		openCode?._tag === "Some"
			? openCode.value.providers.flatMap((provider) =>
					(provider.models ?? []).map((model) => ({
						...model,
						providerId: provider.id,
					})),
				)
			: undefined;
	const directory = yield* Effect.serviceOption(AccountDirectory);
	const catalogs = yield* Effect.all(
		Record.map(PROVIDER_DRIVERS, (traits, driver) =>
			Effect.gen(function* () {
				if (traits.catalogSource === "server") return openCodeCatalog;
				const account = Option.isSome(directory)
					? yield* directory.value.defaultFor(driver)
					: Option.none();
				const models = Option.isSome(account)
					? (facts[`providerModels:${account.value.id}`] ??
						facts.providerModels)
					: facts.providerModels;
				return models
					? catalogFromProviderList(models.providers).filter(
							(model) => harnessForModelProvider(model.providerId) === driver,
						)
					: undefined;
			}),
		),
	);
	const state = (harness: Harness): HarnessDefaultState => {
		const candidate = harnessDefaultPick(
			harness,
			settings,
			openCode?._tag === "Some" ? openCode.value.nativeDefaultModel : undefined,
		);
		if (!candidate) return { status: "missing" };
		const pick = {
			...candidate.model,
			effort: candidate.effort,
			contextWindow: candidate.contextWindow,
		};
		const catalog = catalogs[harness];
		if (
			catalog === undefined &&
			harnessForModelProvider(pick.providerId) === harness
		)
			return { pick, status: "unverified" };
		const resolved = resolveTurnSettings(candidate, catalog ?? []);
		return Result.isFailure(resolved)
			? { pick, status: "invalid", problem: resolved.failure.message }
			: {
					pick: {
						...resolved.success.model,
						effort: resolved.success.effort,
						contextWindow: resolved.success.contextWindow,
					},
					status: "ok",
				};
	};
	return {
		_tag: "harnessDefaults",
		...Record.map(PROVIDER_DRIVERS, (_, driver) => state(driver)),
	} as const;
});

export const readTextGenerationState = Effect.fnUntraced(function* (
	setting: TextGenerationSetting,
) {
	const config = yield* ConfigTag;
	const selection = loadGlobalSettings(config.configDir)[setting] ?? null;
	const effective = selection ?? BUILTIN_TEXT_GENERATION[setting];
	const directory = yield* Effect.serviceOption(AccountDirectory);
	if (Option.isNone(directory))
		return { selection, status: "unverified" } satisfies TextGenerationState;
	const account = yield* resolveTextGenerationAccount(
		effective,
		directory.value,
	);
	const facts = yield* Ref.get((yield* ProjectSettingsTag).live);
	const { status, problem } = resolveTextGeneration(
		effective,
		account,
		(account) => {
			const catalog = facts[`providerModels:${account.id}`];
			return catalog ? catalogFromProviderList(catalog.providers) : undefined;
		},
	);
	return {
		selection,
		status,
		...(problem === undefined ? {} : { problem }),
	} satisfies TextGenerationState;
});

const readTextGenerationStates = Effect.all({
	titleGeneration: readTextGenerationState("titleGeneration"),
	summaryGeneration: readTextGenerationState("summaryGeneration"),
});

/** Catalog-dependent settings are recomputed on the receiving project. */
export const refreshModelSettings: Effect.Effect<void> = Effect.gen(
	function* () {
		const config = yield* Effect.serviceOption(ConfigTag);
		const projectSettings = yield* Effect.serviceOption(ProjectSettingsTag);
		if (config._tag === "None" || projectSettings._tag === "None") return;
		yield* Effect.gen(function* () {
			yield* publishProjectSetting(yield* readHarnessDefaults);
			for (const _tag of ["titleGeneration", "summaryGeneration"] as const)
				yield* publishProjectSetting({
					_tag,
					...(yield* readTextGenerationState(_tag)),
				});
		}).pipe(
			Effect.provideService(ConfigTag, config.value),
			Effect.provideService(ProjectSettingsTag, projectSettings.value),
		);
	},
);

/** The user's default model, else OpenCode's native one. */
const defaultModelRow = (
	defaults: OverridesState,
	nativeDefault: ModelOverride | undefined,
) => {
	const defaultModel = defaults.defaultModel ?? nativeDefault;
	return {
		_tag: "defaultModel",
		...(defaultModel
			? { model: defaultModel.modelID, provider: defaultModel.providerID }
			: {}),
		variant: defaults.defaultVariant,
	} as const;
};

/**
 * The model catalog calls this on each refresh of the default instance. Under
 * the lock it compares the cached native default with `announced`, the one it
 * last saw, so neither a concurrent refresh nor a switched default account can
 * leave browsers on a stale row.
 */
export const publishNativeDefaultModel = (
	announced: Ref.Ref<ModelOverride | undefined>,
) =>
	Effect.gen(function* () {
		const { globalSync } = yield* ProjectSettingsTag;
		yield* globalSync.withPermits(1)(
			Effect.gen(function* () {
				const native = yield* nativeDefaultModel;
				const previous = yield* Ref.getAndSet(announced, native);
				if (
					previous?.providerID === native?.providerID &&
					previous?.modelID === native?.modelID
				)
					return;
				const defaults = yield* Ref.get(yield* OverridesStateTag);
				if (defaults.defaultModel === undefined)
					yield* publishProjectSetting(defaultModelRow(defaults, native));
			}),
		);
	});

const globalSettingRows = (
	settings: GlobalSettings,
	defaults: OverridesState,
	textGeneration: Record<TextGenerationSetting, TextGenerationState>,
	nativeDefault: ModelOverride | undefined,
) =>
	({
		defaultModel: defaultModelRow(defaults, nativeDefault),
		visibility: {
			_tag: "visibility",
			hiddenModels: settings.hiddenModels ?? [],
			hiddenAgents: settings.hiddenAgents ?? [],
		},
		defaultPermissionMode: {
			_tag: "defaultPermissionMode",
			mode: defaults.defaultPermissionMode,
		},
		defaultSessionMode: {
			_tag: "defaultSessionMode",
			mode: settings.defaultSessionMode ?? "local",
		},
		terminalKeys: {
			_tag: "terminalKeys",
			terminalKeys: settings.terminalKeys ?? DEFAULT_TERMINAL_KEYS,
		},
		titleGeneration: {
			_tag: "titleGeneration",
			...textGeneration.titleGeneration,
		},
		summaryGeneration: {
			_tag: "summaryGeneration",
			...textGeneration.summaryGeneration,
		},
		claudeSettings: {
			_tag: "claudeSettings",
			overrides: settings.claudeSettings ?? {},
		},
	}) satisfies Record<GlobalProjectSetting["_tag"], GlobalProjectSetting>;

/** Reload and commit together so a delayed startup cannot restore old defaults. */
export const refreshGlobalDefaults = Effect.gen(function* () {
	const config = yield* ConfigTag;
	const textGeneration = yield* readTextGenerationStates;
	const nativeDefault = yield* nativeDefaultModel;
	return yield* Ref.modify(yield* OverridesStateTag, (state) => {
		const settings = loadGlobalSettings(config.configDir);
		const defaultModel = parseDefaultModel(settings.defaultModel);
		const next: OverridesState = {
			...state,
			defaultModel,
			defaultVariant:
				defaultModel && settings.defaultModel
					? (settings.defaultVariants?.[settings.defaultModel] ?? "")
					: "",
			defaultPermissionMode: settings.defaultPermissionMode ?? "ask",
		};
		return [
			globalSettingRows(settings, next, textGeneration, nativeDefault),
			next,
		];
	});
});

/** Receiving a notification only reloads and publishes locally. */
export const syncGlobalSetting = (tag: GlobalSettingTag) =>
	Effect.gen(function* () {
		const { globalSync } = yield* ProjectSettingsTag;
		yield* globalSync.withPermits(1)(
			Effect.gen(function* () {
				const rows = yield* refreshGlobalDefaults;
				if (tag !== "harnessDefaults") yield* publishProjectSetting(rows[tag]);
				if (tag === "harnessDefaults" || tag === "defaultModel")
					yield* refreshModelSettings;
			}),
		);
	});

/** The origin converges from disk too, before notifying the daemon. */
export const publishGlobalProjectSetting = (tag: GlobalSettingTag) =>
	Effect.gen(function* () {
		yield* syncGlobalSetting(tag);
		yield* (yield* ConfigTag).publishGlobalSetting(tag);
	});

const readProjectSettings = Effect.gen(function* () {
	const config = yield* ConfigTag;
	const defaults = yield* Ref.get(yield* OverridesStateTag);
	const harnessDefaults = yield* readHarnessDefaults;
	const textGeneration = yield* readTextGenerationStates;
	return [
		...Object.values(
			globalSettingRows(
				loadGlobalSettings(config.configDir),
				defaults,
				textGeneration,
				yield* nativeDefaultModel,
			),
		),
		...Object.values(yield* Ref.get((yield* ProjectSettingsTag).live)).filter(
			(fact) => fact._tag !== "harnessDefaults",
		),
		harnessDefaults,
	] satisfies readonly ProjectSetting[];
});

export const subscribeProjectSettings = (): Stream.Stream<
	ProjectSettingsEnvelope,
	never,
	ProjectSettingsTag | OverridesStateTag | ConfigTag
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const { changes, revision, globalSync, browsers } =
				yield* ProjectSettingsTag;
			// Count this tab before subscribing: its own join reaches it through
			// the snapshot, and every other open tab through the stream.
			const countBrowser = (delta: number) =>
				globalSync.withPermits(1)(
					Effect.flatMap(browsers.add(delta), (count) =>
						publishProjectSetting({ _tag: "clientCount", count }),
					),
				);
			yield* Effect.acquireRelease(countBrowser(1), () => countBrowser(-1));
			const dequeue = yield* PubSub.subscribe(changes);
			const rows = yield* readProjectSettings;
			const head: readonly ProjectSettingsEnvelope[] = [
				{ _tag: "snapshot", rows, sequence: yield* Ref.get(revision) },
				{ _tag: "synchronized" },
			];
			return Stream.concat(
				Stream.fromIterable(head),
				Stream.fromSubscription(dequeue),
			);
		}),
	);
