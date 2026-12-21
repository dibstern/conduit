// InstanceManager Service (Effect)
// Per-instance fibers + acquireRelease for health polling.
// State lives in InstanceManagerStateTag (Ref<InstanceManagerState>);
// health poll fibers are tracked in PollerFibersTag (FiberMap<string>).
//
// Exported free functions can be used directly in Effect pipelines.
// Account and runtime config writes share one lock; account capacity checks and
// memory changes commit only after their joined daemon.json section saves.

import { existsSync } from "node:fs";
import {
	Clock,
	Context,
	Duration,
	Effect,
	FiberMap,
	HashMap,
	Layer,
	Option,
	PubSub,
	Record,
	Ref,
	Schedule,
	Scope,
	Semaphore,
} from "effect";
import {
	type AccountChange,
	type AccountsState,
	accountsStateFromInstances,
	apply as applyAccountsChange,
	assignAccountColorSlots,
	HIDDEN_CURSOR_ENV_KEYS,
	materializeDefault,
} from "../../../account-directory.js";
import { DEFAULT_OPENCODE_URL } from "../../../constants.js";
import {
	type Account,
	AccountChangeRejected,
} from "../../../contracts/account.js";
import type { ObservedOpenCodeProcess } from "../../../contracts/managed-opencode.js";
import {
	getProviderDriver,
	MANAGED_OPENCODE_ACCOUNT_ID,
	PROVIDER_DRIVERS,
} from "../../../contracts/provider-instance.js";
import { instanceNotFound } from "../../../instance/instance-errors.js";
import {
	availableOpenCodePort,
	canReuseManagedOpenCode,
	commitManagedOpenCodeSpawn,
	inspectManagedOpenCodeProcess,
	isProcessAlive,
	ManagedOpenCodeProcessError,
	type ManagedOpenCodeRecord,
	managedOpenCodeEnv,
	probeOpenCodeHealth,
	publicManagedOpenCodeEnv,
	spawnManagedOpenCode,
	stopManagedOpenCode,
	waitForOpenCodeHealth,
} from "../../../instance/managed-opencode-process.js";
import {
	type ClaudeConfigDir,
	captureClaudeLaunchLogin,
} from "../../../provider/claude/claude-sdk-env.js";
import {
	discoverCodex,
	discoverCodexEffect,
} from "../../../provider/codex/codex-discovery.js";
import { discoverCursorEffect } from "../../../provider/cursor/cursor-runner-driver.js";
import { cursorUsageSource } from "../../../provider/cursor/cursor-usage.js";
import type { OpenCodeInstance } from "../../../shared-types.js";
import { isRecord } from "../../../utils.js";
import {
	AccountDirectory,
	AccountDirectoryLive,
	AccountDirectoryStateLive,
} from "./account-directory.js";
import { AccountResourceScopesTag } from "./account-resource-scopes.js";

export { InstanceNotFound } from "../../../instance/instance-errors.js";

import { ConfigWriteError, DaemonConfigFile } from "./daemon-config-file.js";
import {
	DaemonEvent,
	DaemonEventBusTag,
	publishInstanceError,
	publishInstanceStatusChanged,
	publishProviderInstanceRemoved,
} from "./daemon-pubsub.js";
import { DaemonSettings } from "./daemon-settings.js";
import { type DaemonInstanceConfig, DaemonStateTag } from "./daemon-state.js";
import { InstanceHealthCheckTag } from "./instance-health-service.js";
import {
	defaultInstanceForUrl,
	resolveSmartDefaultInstance,
	type SmartDefaultInstanceOptions,
} from "./opencode-smart-default.js";

export type AddInstanceInput = Omit<
	Extract<AccountChange, { _tag: "Add" }>,
	"_tag"
>;

export interface InstanceManagerConfig {
	maxInstances: number;
	healthPollIntervalMs: number;
	maxRestartsPerWindow: number;
	restartWindowMs: number;
}

const DEFAULT_CONFIG: InstanceManagerConfig = {
	maxInstances: 5,
	healthPollIntervalMs:
		process.env["NODE_ENV"] === "test"
			? Number(process.env["CONDUIT_TEST_HEALTH_POLL_INTERVAL_MS"] ?? 5000)
			: 5000,
	maxRestartsPerWindow:
		process.env["NODE_ENV"] === "test"
			? Number(process.env["CONDUIT_TEST_OPENCODE_MAX_RESTARTS"] ?? 5)
			: 5,
	restartWindowMs: 60_000,
};

export class ManagedOpenCodeLifecycleTag extends Context.Service<
	ManagedOpenCodeLifecycleTag,
	{
		readonly start: (
			instance: OpenCodeInstance,
		) => Effect.Effect<void, ConfigWriteError>;
		readonly withLock: <A, E, R>(
			effect: Effect.Effect<A, E, R>,
		) => Effect.Effect<A, E, R>;
	}
>()("ManagedOpenCodeLifecycle") {}

const withManagedOpenCodeLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const lifecycle = yield* Effect.serviceOption(ManagedOpenCodeLifecycleTag);
		return yield* Option.isSome(lifecycle)
			? lifecycle.value.withLock(effect)
			: effect;
	});

export interface InstanceManagerState {
	instances: HashMap.HashMap<string, OpenCodeInstance>;
	externalUrls: HashMap.HashMap<string, string>;
	restartTimestamps: HashMap.HashMap<string, ReadonlyArray<number>>;
	config: InstanceManagerConfig;
	stopManagedProcesses?: boolean;
	/** Recovery identities and credentials never enter the browser read model. */
	managedProcesses?: HashMap.HashMap<string, ManagedOpenCodeRecord>;
	/** The process last seen behind each external OpenCode URL. */
	observedProcesses?: HashMap.HashMap<string, ObservedOpenCodeProcess>;
	/** Set until the default instance's first start resolves the smart default there. */
	smartDefaultUrl?: string;
}

export interface InstanceManagerStateOptions
	extends SmartDefaultInstanceOptions {
	readonly launchLogin?: ClaudeConfigDir;
	readonly accountsState?: AccountsState;
}

export const emptyInstanceManagerState = (
	config?: Partial<InstanceManagerConfig>,
): InstanceManagerState => ({
	instances: HashMap.empty(),
	externalUrls: HashMap.empty(),
	restartTimestamps: HashMap.empty(),
	config: { ...DEFAULT_CONFIG, ...config },
	stopManagedProcesses: false,
	managedProcesses: HashMap.empty(),
});

const buildInstanceManagerState = (
	config?: Partial<InstanceManagerConfig>,
	initialInstances: ReadonlyArray<DaemonInstanceConfig> = [],
): InstanceManagerState => {
	const now = Date.now();
	return {
		instances: HashMap.fromIterable(
			initialInstances
				.filter(
					(instance) =>
						getProviderDriver(instance.driver ?? "opencode")
							?.runsOpenCodeServer,
				)
				.map((instance) => {
					const driver = instance.driver ?? "opencode";
					const traits = getProviderDriver(driver);
					const opencodeInstance: OpenCodeInstance = {
						id: instance.id,
						name: instance.name,
						port: instance.port,
						managed: instance.managed,
						driver,
						// Nothing runs at startup; re-adoption marks survivors healthy.
						status: "stopped",
						restartCount: 0,
						createdAt: now,
						...(instance.env !== undefined
							? {
									env:
										traits?.runsOpenCodeServer && instance.managed
											? publicManagedOpenCodeEnv(instance.env)
											: instance.env,
								}
							: {}),
						...(traits?.runsOpenCodeServer &&
						instance.managed &&
						instance.pid !== undefined
							? { pid: instance.pid, version: instance.version }
							: {}),
						...(instance.configDir !== undefined
							? { configDir: instance.configDir }
							: {}),
						...(traits?.runsOpenCodeServer && instance.url !== undefined
							? { url: instance.url }
							: {}),
					};
					return [instance.id, opencodeInstance] as const;
				}),
		),
		externalUrls: HashMap.fromIterable(
			initialInstances.flatMap((instance) =>
				instance.url === undefined ||
				!getProviderDriver(instance.driver ?? "opencode")?.runsOpenCodeServer
					? []
					: ([[instance.id, instance.url]] as const),
			),
		),
		restartTimestamps: HashMap.empty(),
		config: { ...DEFAULT_CONFIG, ...config },
		stopManagedProcesses: false,
		managedProcesses: HashMap.fromIterable(
			initialInstances
				.filter(
					(instance) =>
						instance.managed &&
						getProviderDriver(instance.driver ?? "opencode")
							?.runsOpenCodeServer,
				)
				.map(
					(instance) =>
						[
							instance.id,
							{
								port: instance.port,
								...(instance.env !== undefined ? { env: instance.env } : {}),
								...(instance.pid !== undefined ? { pid: instance.pid } : {}),
								...(instance.processIdentity !== undefined
									? { processIdentity: instance.processIdentity }
									: {}),
								...(instance.version !== undefined
									? { version: instance.version }
									: {}),
								...(instance.processStopped ? { processStopped: true } : {}),
							},
						] as const,
				),
		),
		observedProcesses: observedProcessesOf(initialInstances),
	};
};

const observedProcessesOf = (instances: ReadonlyArray<DaemonInstanceConfig>) =>
	HashMap.fromIterable(
		instances.flatMap((instance) =>
			instance.managed || instance.observedProcess === undefined
				? []
				: ([[instance.id, instance.observedProcess]] as const),
		),
	);

/** An external instance's observed process, as its daemon.json entry keeps it. */
const observedProcessEntry = (
	state: InstanceManagerState,
	instanceId: string,
	managed: boolean,
) => {
	const observed = HashMap.get(
		state.observedProcesses ?? HashMap.empty(),
		instanceId,
	);
	return !managed && Option.isSome(observed)
		? { observedProcess: observed.value }
		: {};
};

/** Seeds the default instance without probing; smart default resolves on first start. */
const buildInitialInstanceManagerState = (
	config: Partial<InstanceManagerConfig> | undefined,
	initialInstances: ReadonlyArray<DaemonInstanceConfig>,
	options: InstanceManagerStateOptions | undefined,
): InstanceManagerState => {
	const smartDefaultUrl = options?.smartDefault
		? (options.smartDefaultUrl ?? DEFAULT_OPENCODE_URL)
		: undefined;
	const defaultUrl = options?.defaultOpencodeUrl ?? smartDefaultUrl;
	const existingDefault = initialInstances.find(
		(instance) => instance.id === MANAGED_OPENCODE_ACCOUNT_ID,
	);
	const state = buildInstanceManagerState(
		config,
		existingDefault || defaultUrl === undefined
			? initialInstances
			: [defaultInstanceForUrl(defaultUrl), ...initialInstances],
	);
	return smartDefaultUrl !== undefined &&
		getProviderDriver(existingDefault?.driver ?? "opencode")
			?.runsOpenCodeServer &&
		HashMap.has(state.instances, MANAGED_OPENCODE_ACCOUNT_ID)
		? { ...state, smartDefaultUrl }
		: state;
};

const initialInstanceConfigs = (
	instances: ReadonlyArray<DaemonInstanceConfig>,
	options: InstanceManagerStateOptions | undefined,
) => {
	const url =
		options?.defaultOpencodeUrl ??
		(options?.smartDefault
			? (options.smartDefaultUrl ?? DEFAULT_OPENCODE_URL)
			: undefined);
	return url === undefined ||
		instances.some((instance) => instance.id === MANAGED_OPENCODE_ACCOUNT_ID)
		? instances
		: [defaultInstanceForUrl(url), ...instances];
};

/** Tag for the mutable InstanceManagerState Ref in the Effect Context. */
export class InstanceManagerStateTag extends Context.Service<
	InstanceManagerStateTag,
	Ref.Ref<InstanceManagerState>
>()("InstanceManagerState") {}

/** Serializes the joined account metadata and managed-runtime config section. */
export class InstanceConfigWriteLockTag extends Context.Service<
	InstanceConfigWriteLockTag,
	Semaphore.Semaphore
>()("InstanceConfigWriteLock") {}

/** Tag for the FiberMap tracking per-instance health poll fibers. */
export class PollerFibersTag extends Context.Service<
	PollerFibersTag,
	FiberMap.FiberMap<string>
>()("PollerFibers") {}

/**
 * Create a Layer providing both InstanceManagerStateTag and PollerFibersTag.
 *
 * FiberMap.make requires a Scope (fibers are interrupted on scope close),
 * so this Layer is scoped — callers must use it.scoped or Effect.scoped.
 *
 * @param config - Optional config overrides (e.g. maxInstances).
 */
export function makeInstanceManagerStateLive(
	config?: Partial<InstanceManagerConfig>,
	initialInstances: ReadonlyArray<DaemonInstanceConfig> = [],
	options?: InstanceManagerStateOptions,
): Layer.Layer<
	| InstanceManagerStateTag
	| PollerFibersTag
	| AccountDirectory
	| InstanceConfigWriteLockTag
> {
	const seeded = initialInstanceConfigs(initialInstances, options);
	const accountsState = options?.accountsState;
	const runtimeAccounts =
		accountsState === undefined
			? []
			: accountsStateFromInstances(
					assignAccountColorSlots(
						seeded
							.filter(
								(instance) =>
									getProviderDriver(instance.driver ?? "opencode")
										?.runsOpenCodeServer &&
									!accountsState.accounts.some(
										(account) => account.id === instance.id,
									) &&
									!accountsState.deleted.some(
										(account) => account.id === instance.id,
									),
							)
							.map((instance) => ({
								...instance,
								driver: "opencode" as const,
							})),
						accountsState.accounts,
					),
					accountsState.launchLogin,
				).accounts;
	return Layer.unwrap(
		Effect.gen(function* () {
			const runtime = yield* InstanceManagerStateTag;
			const readOpenCodeStatuses = Effect.map(
				Ref.get(runtime),
				(state) =>
					new Map(
						Array.from(
							HashMap.values(state.instances),
							(instance) => [instance.id, instance.status] as const,
						),
					),
			);
			const accounts = [...runtimeAccounts, ...(accountsState?.accounts ?? [])];
			return accountsState === undefined
				? AccountDirectoryLive(
						options?.launchLogin ?? captureClaudeLaunchLogin(process.env),
						readOpenCodeStatuses,
						seeded,
						config?.maxInstances ?? DEFAULT_CONFIG.maxInstances,
					)
				: AccountDirectoryStateLive(
						{
							...accountsState,
							accounts,
							defaults: {
								...accountsState.defaults,
								opencode: materializeDefault(
									accounts,
									"opencode",
									Option.getOrUndefined(accountsState.defaults.opencode),
									[],
								),
							},
						},
						readOpenCodeStatuses,
					);
		}),
	).pipe(
		Layer.provideMerge(makeOpenCodeRuntimeStateLive(config, seeded, options)),
	);
}

/** Projects need runtime state without replacing the daemon's account directory. */
export function makeOpenCodeRuntimeStateLive(
	config?: Partial<InstanceManagerConfig>,
	initialInstances: ReadonlyArray<DaemonInstanceConfig> = [],
	options?: InstanceManagerStateOptions,
): Layer.Layer<
	InstanceManagerStateTag | PollerFibersTag | InstanceConfigWriteLockTag
> {
	return Layer.effect(
		InstanceManagerStateTag,
		Ref.make(
			buildInitialInstanceManagerState(config, initialInstances, options),
		),
	).pipe(
		Layer.merge(
			Layer.mergeAll(
				Layer.effect(PollerFibersTag, FiberMap.make<string>()),
				Layer.effect(InstanceConfigWriteLockTag, Semaphore.make(1)),
			),
		),
	);
}

const pollerKey = (id: string) => `poller:${id}`;
const restartKey = (id: string) => `restart:${id}`;

const withInstanceConfigWriteLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const lock = yield* InstanceConfigWriteLockTag;
		return yield* lock.withPermits(1)(effect.pipe(Effect.uninterruptible));
	});

const saveInstanceState = (
	accounts: AccountsState,
	update: (state: InstanceManagerState) => InstanceManagerState,
) =>
	Effect.gen(function* () {
		const ref = yield* InstanceManagerStateTag;
		const file = yield* DaemonConfigFile;
		yield* file.save(
			renderInstanceConfigSection(accounts, update(yield* Ref.get(ref))),
		);
		yield* Ref.update(ref, update);
		return yield* Ref.get(ref);
	});

const updatePersistedInstanceState = (
	update: (state: InstanceManagerState) => InstanceManagerState,
) =>
	withInstanceConfigWriteLock(
		Effect.gen(function* () {
			const accounts = yield* (yield* AccountDirectory).snapshot;
			return yield* saveInstanceState(accounts, update);
		}),
	);

/** Persist startup refreshes through the same owner transaction as mutations. */
export const persistInstanceState = updatePersistedInstanceState(
	(state) => state,
).pipe(Effect.asVoid);

const changedAccount = (change: AccountChange, accounts: AccountsState) =>
	change._tag === "Add"
		? accounts.accounts.at(-1)
		: accounts.accounts.find((account) => account.id === change.id);

const runsOpenCode = (account: { readonly driver: string } | undefined) =>
	account !== undefined &&
	getProviderDriver(account.driver)?.runsOpenCodeServer === true;

const withoutInstanceRuntime =
	(id: string) =>
	(state: InstanceManagerState): InstanceManagerState => ({
		...state,
		instances: HashMap.remove(state.instances, id),
		externalUrls: HashMap.remove(state.externalUrls, id),
		restartTimestamps: HashMap.remove(state.restartTimestamps, id),
		managedProcesses: HashMap.remove(
			state.managedProcesses ?? HashMap.empty(),
			id,
		),
		observedProcesses: HashMap.remove(
			state.observedProcesses ?? HashMap.empty(),
			id,
		),
	});

/** Process shutdown can be slow, so it runs before the short section-write lock. */
const stopProcessLeavingOpenCode = (
	change: AccountChange,
	prospective: AccountsState,
) =>
	Effect.gen(function* () {
		if (
			change._tag === "Add" ||
			runsOpenCode(changedAccount(change, prospective))
		)
			return;
		const state = yield* Ref.get(yield* InstanceManagerStateTag);
		const record = HashMap.get(
			state.managedProcesses ?? HashMap.empty(),
			change.id,
		);
		if (Option.isSome(record)) yield* stopRecordedManagedOpenCode(record.value);
	});

/** Reconcile pollers and tell listeners once the change and its runtime are saved. */
const announceAccountChange = (
	change: AccountChange,
	account: Account | undefined,
	addedRuntime: boolean,
) =>
	Effect.gen(function* () {
		const id = account?.id ?? change.id ?? "";
		const fibers = yield* PollerFibersTag;
		if (!runsOpenCode(account)) {
			yield* FiberMap.remove(fibers, pollerKey(id));
			yield* FiberMap.remove(fibers, restartKey(id));
		} else if (addedRuntime)
			yield* FiberMap.run(
				fibers,
				pollerKey(id),
				Effect.never.pipe(Effect.interruptible),
			);
		if (change._tag === "Remove") yield* publishProviderInstanceRemoved(id);
		else if (change._tag === "Update") yield* publishInstanceStatusChanged(id);
	});

/** Save account metadata and its reconciled runtime before publishing either. */
export const applyAccountChange = (change: AccountChange) =>
	Effect.gen(function* () {
		const directory = yield* AccountDirectory;
		const config = yield* Effect.serviceOption(DaemonSettings);
		const usageOrder = Option.isSome(config)
			? ((yield* config.value.get).usageLimits?.order ?? [])
			: [];
		const current = yield* directory.snapshot;
		const cursorChange =
			change._tag !== "Add" &&
			current.accounts.some(
				(account) => account.id === change.id && account.driver === "cursor",
			);
		yield* stopProcessLeavingOpenCode(
			change,
			yield* Effect.fromResult(
				applyAccountsChange(current, change, usageOrder),
			),
		);
		let invalidateId: string | undefined;
		let addedRuntime = false;
		const committed = yield* withInstanceConfigWriteLock(
			directory.apply(change, usageOrder, (next) =>
				Effect.gen(function* () {
					const account = changedAccount(change, next);
					const id = account?.id ?? change.id ?? "";
					const before = yield* Ref.get(yield* InstanceManagerStateTag);
					if (!runsOpenCode(account))
						yield* saveInstanceState(next, withoutInstanceRuntime(id));
					else if (account?.driver === "opencode") {
						const now = yield* Clock.currentTimeMillis;
						yield* saveInstanceState(
							next,
							(state: InstanceManagerState): InstanceManagerState => {
								const prior = Option.getOrUndefined(
									HashMap.get(state.instances, id),
								);
								const record = Option.getOrUndefined(
									HashMap.get(state.managedProcesses ?? HashMap.empty(), id),
								);
								const {
									configDir: _folder,
									env: _env,
									url: _url,
									...runtime
								} = prior ?? {};
								const managed = prior?.managed ?? account.managed ?? false;
								const port =
									(change._tag === "Update"
										? change.updates.port
										: undefined) ??
									prior?.port ??
									account.port ??
									0;
								const url = managed
									? undefined
									: (Option.getOrUndefined(
											HashMap.get(state.externalUrls, id),
										) ?? account.url);
								const instance: OpenCodeInstance = {
									...runtime,
									id,
									name: account.name,
									driver: "opencode",
									port,
									managed,
									status: prior?.status ?? "starting",
									restartCount: prior?.restartCount ?? 0,
									createdAt: prior?.createdAt ?? now,
									...(account.configuredFolder === undefined
										? {}
										: { configDir: account.configuredFolder }),
									...(url === undefined ? {} : { url }),
									...(account.env === undefined
										? {}
										: {
												env: managed
													? publicManagedOpenCodeEnv(account.env)
													: { ...account.env },
											}),
								};
								const processes = state.managedProcesses ?? HashMap.empty();
								return {
									...state,
									instances: HashMap.set(state.instances, id, instance),
									externalUrls:
										url === undefined
											? HashMap.remove(state.externalUrls, id)
											: HashMap.set(state.externalUrls, id, url),
									managedProcesses: managed
										? HashMap.set(processes, id, {
												...record,
												port,
												...(account.env === undefined
													? {}
													: {
															env: {
																...account.env,
																// A managed account keeps the generated server password its env does not name.
																...(record?.env?.[
																	"OPENCODE_SERVER_PASSWORD"
																] !== undefined &&
																	account.env["OPENCODE_SERVER_PASSWORD"] ===
																		undefined && {
																		OPENCODE_SERVER_PASSWORD:
																			record.env["OPENCODE_SERVER_PASSWORD"],
																		OPENCODE_SERVER_USERNAME:
																			record.env["OPENCODE_SERVER_USERNAME"] ??
																			"opencode",
																	}),
															},
														}),
											})
										: processes,
								};
							},
						);
						addedRuntime = !HashMap.has(before.instances, id);
					} else yield* saveInstanceState(next, (state) => state);
					if (
						change._tag === "Remove" ||
						(cursorChange && change._tag === "Update")
					)
						invalidateId = change.id;
				}),
			),
		).pipe(
			Effect.tap((next) =>
				announceAccountChange(
					change,
					changedAccount(change, next),
					addedRuntime,
				),
			),
			// A saved change is always announced, even if its caller is cancelled.
			Effect.uninterruptible,
			// The commit can finish despite cancellation. Finalize outside its lock:
			// interrupted account work may read the directory during cleanup.
			Effect.ensuring(
				Effect.gen(function* () {
					if (invalidateId === undefined) return;
					const resources = yield* Effect.serviceOption(
						AccountResourceScopesTag,
					);
					if (Option.isSome(resources))
						yield* resources.value.invalidate(invalidateId);
				}),
			),
		);
		yield* PubSub.publish(
			yield* DaemonEventBusTag,
			DaemonEvent.DaemonSessionsChanged(),
		);
		return changedAccount(change, committed);
	}).pipe(
		withManagedOpenCodeLock,
		Effect.mapError((error) =>
			error instanceof AccountChangeRejected ||
			error instanceof ConfigWriteError
				? error
				: new AccountChangeRejected({
						id: change.id ?? "",
						reason: error instanceof Error ? error.message : String(error),
					}),
		),
		Effect.withSpan("account.apply"),
	);

export const addInstance = (input: AddInstanceInput) =>
	applyAccountChange({ ...input, _tag: "Add" }).pipe(
		Effect.flatMap((account) =>
			account === undefined
				? Effect.fail(
						new AccountChangeRejected({
							id: input.id ?? "",
							reason: "Account allocation failed",
						}),
					)
				: getInstance(account.id).pipe(
						Effect.mapError(
							(error) =>
								new AccountChangeRejected({
									id: account.id,
									reason: error.message ?? `Instance "${account.id}" not found`,
								}),
						),
					),
		),
	);

export const removeInstance = (instanceId: string) =>
	applyAccountChange({ _tag: "Remove", id: instanceId }).pipe(Effect.asVoid);

// A deleted Codex account is a choice to keep, not a gap to refill.
const codexAccountKnown = Effect.gen(function* () {
	const { accounts, deleted } = yield* (yield* AccountDirectory).snapshot;
	return [...accounts, ...deleted].some(({ driver }) => driver === "codex");
});

/** Background work: adds a signed-in Codex CLI as an account once. */
export const addDefaultCodexAccount = Effect.gen(function* () {
	if (yield* codexAccountKnown) return;
	const discovered = yield* discoverCodex().pipe(
		Effect.catch((failure) =>
			Effect.logDebug(
				"Codex default account discovery unavailable",
				failure,
			).pipe(Effect.as(undefined)),
		),
	);
	if (!discovered?.signedIn) return;
	if (yield* codexAccountKnown) return;
	yield* addInstance({ name: "Codex", driver: "codex" });
	yield* PubSub.publish(
		yield* DaemonEventBusTag,
		DaemonEvent.InstancesChanged(),
	);
}).pipe(
	Effect.catch((failure) =>
		Effect.logWarning("Codex default account could not be added", failure),
	),
);

// Capabilities describe the adapter, not persisted instance configuration.
function instanceInfo(instance: OpenCodeInstance): OpenCodeInstance {
	const driver = instance.driver ?? "opencode";
	const traits = getProviderDriver(driver);
	return {
		...instance,
		...(instance.env === undefined
			? {}
			: {
					env: Object.fromEntries(
						Object.entries(instance.env).filter(
							([key]) => !HIDDEN_CURSOR_ENV_KEYS.has(key),
						),
					),
				}),
		capabilities: traits?.sessionCapabilities ?? {
			supportsMultiFolder: false,
			supportsWorktree: false,
		},
	};
}

/** Publish account metadata together with its OpenCode runtime status. */
export const getInstances = Effect.gen(function* () {
	const directory = yield* AccountDirectory;
	const accounts = yield* directory.list;
	const config = yield* Effect.serviceOption(DaemonSettings);
	const binding = Option.isSome(config)
		? (yield* config.value.get).cursorUsageBinding
		: undefined;
	const state = yield* Ref.get(yield* InstanceManagerStateTag);
	return accounts.map((account): OpenCodeInstance => {
		const runtime = Option.getOrUndefined(
			HashMap.get(state.instances, account.id),
		);
		return instanceInfo({
			...(runtime ?? {
				status: account.driver === "opencode" ? "stopped" : "healthy",
				restartCount: 0,
				createdAt: 0,
			}),
			id: account.id,
			name: account.name,
			...(account.colorSlot === undefined
				? {}
				: { colorSlot: account.colorSlot }),
			driver: account.driver,
			port:
				account.driver === "opencode"
					? (runtime?.port ?? account.port ?? 0)
					: 0,
			managed:
				account.driver === "opencode" &&
				(runtime?.managed ?? account.managed ?? false),
			...(account.configuredFolder === undefined
				? {}
				: { configDir: account.configuredFolder }),
			...(runtime?.url !== undefined
				? { url: runtime.url }
				: account.driver === "opencode" && account.url !== undefined
					? { url: account.url }
					: {}),
			...(account.env === undefined
				? {}
				: {
						env:
							account.driver === "opencode" &&
							(runtime?.managed ?? account.managed)
								? publicManagedOpenCodeEnv(account.env)
								: { ...account.env },
					}),
			isDefault: account.isDefault,
			usageEligible:
				PROVIDER_DRIVERS[account.driver].usageHarness !== undefined &&
				account.usageEligible,
			...(account.driver === "cursor"
				? { cursorUsageSource: cursorUsageSource(account, binding) }
				: {}),
		});
	});
}).pipe(Effect.withSpan("instance.getAll"));

/** Mutation replies validate only the affected account, leaving other probes to inventory reads. */
export const discoverInstancesFor = (instanceId?: string) =>
	Effect.gen(function* () {
		const instances = yield* getInstances;
		const accounts = yield* (yield* AccountDirectory).list;
		const daemon = yield* Effect.serviceOption(DaemonStateTag);
		const configDir = Option.isSome(daemon)
			? (yield* Ref.get(daemon.value)).configDir
			: undefined;
		const availability = new Map<
			string,
			{
				available: boolean;
				unavailableReason?: string;
				unavailableCode?: "auth_required" | "codex_version_unsupported";
			}
		>();
		yield* Effect.forEach(
			instanceId === undefined
				? accounts
				: accounts.filter((account) => account.id === instanceId),
			(account) =>
				Effect.gen(function* () {
					const discover =
						account.driver === "codex"
							? discoverCodexEffect(account, undefined, configDir)
							: account.driver === "cursor"
								? discoverCursorEffect(account)
								: undefined;
					if (!discover) return;
					const result = yield* Effect.result(discover);
					availability.set(
						account.id,
						result._tag === "Success"
							? { available: true }
							: {
									available: false,
									unavailableReason:
										result.failure.cause instanceof Error
											? result.failure.cause.message
											: "Provider discovery failed",
									...(result.failure.code === "auth_required" ||
									result.failure.code === "codex_version_unsupported"
										? { unavailableCode: result.failure.code }
										: {}),
								},
					);
				}),
			{ concurrency: "unbounded", discard: true },
		);
		return instances.map((instance) => ({
			...instance,
			...availability.get(instance.id),
		}));
	}).pipe(Effect.withSpan("instance.discover"));

export const discoverInstances = discoverInstancesFor();

/** Get a live account's read model; status reads never apply routing fallbacks. */
export const getInstance = (instanceId: string) =>
	getInstances.pipe(
		Effect.flatMap((instances) => {
			const instance = instances.find((item) => item.id === instanceId);
			return instance === undefined
				? Effect.fail(instanceNotFound(instanceId))
				: Effect.succeed(instance);
		}),
		Effect.withSpan("instance.get"),
	);

export const getManagedOpenCodeProcessEnv = (instanceId: string) =>
	Effect.gen(function* () {
		const ref = yield* InstanceManagerStateTag;
		const record = HashMap.get(
			(yield* Ref.get(ref)).managedProcesses ?? HashMap.empty(),
			instanceId,
		);
		return Option.isSome(record) ? record.value.env : undefined;
	});

export const getManagedOpenCodeProcessIdentity = (instanceId: string) =>
	Effect.gen(function* () {
		const state = yield* Ref.get(yield* InstanceManagerStateTag);
		const record = HashMap.get(
			state.managedProcesses ?? HashMap.empty(),
			instanceId,
		);
		return Option.isSome(record)
			? record.value.processIdentity?.token
			: undefined;
	});

export const getObservedOpenCodeProcess = (instanceId: string) =>
	Effect.map(Effect.flatMap(InstanceManagerStateTag, Ref.get), (state) =>
		Option.getOrUndefined(
			HashMap.get(state.observedProcesses ?? HashMap.empty(), instanceId),
		),
	);

/** Persisted so a daemon restart keeps the label of a process it saw. */
export const recordObservedOpenCodeProcess = (
	instanceId: string,
	observed: ObservedOpenCodeProcess,
) =>
	updatePersistedInstanceState((state) => ({
		...state,
		observedProcesses: HashMap.set(
			state.observedProcesses ?? HashMap.empty(),
			instanceId,
			observed,
		),
	})).pipe(Effect.asVoid);

/**
 * Cached stopped status can also mean failed adoption of a still-live process, so this reads the
 * record. Only a recorded process found dead, or conduit's own verified stop, proves none runs. A
 * record naming no process cannot tell (a restart drops damaged identity), and a failed health check
 * alone is not loss (CONTRACT.md 3046-3047), so its orphan waits (659-661).
 */
const isManagedOpenCodeStopped = (
	instance: Option.Option<OpenCodeInstance>,
	record: ManagedOpenCodeRecord,
) =>
	Option.isSome(instance) &&
	instance.value.managed &&
	getProviderDriver(instance.value.driver ?? "opencode")?.runsOpenCodeServer ===
		true &&
	(record.pid !== undefined ||
		record.processIdentity !== undefined ||
		record.processStopped === true) &&
	(!record.pid || !isProcessAlive(record.pid)) &&
	(!record.processIdentity ||
		!isProcessAlive(record.processIdentity.supervisorPid));

/** The managed process record that proves none runs, read under the lifecycle lock so a fresh
 *  spawn's record is never taken for the dead one. None when nothing proves it. */
export const stoppedManagedOpenCode = (instanceId: string) =>
	withManagedOpenCodeLock(
		Effect.gen(function* () {
			const state = yield* Ref.get(yield* InstanceManagerStateTag);
			return Option.filter(
				HashMap.get(state.managedProcesses ?? HashMap.empty(), instanceId),
				(record) =>
					isManagedOpenCodeStopped(
						HashMap.get(state.instances, instanceId),
						record,
					),
			);
		}),
	);

/** Accounts own configuration; OpenCode contributes only process recovery data. */
export function persistedInstanceConfigs(
	accounts: ReadonlyArray<Account>,
	state: InstanceManagerState,
): DaemonInstanceConfig[] {
	return accounts.map((account): DaemonInstanceConfig => {
		const runtime = Option.getOrUndefined(
			HashMap.get(state.instances, account.id),
		);
		const record = Option.getOrUndefined(
			HashMap.get(state.managedProcesses ?? HashMap.empty(), account.id),
		);
		const managed =
			account.driver === "opencode" &&
			(runtime?.managed ?? account.managed ?? false);
		const pid = record?.pid ?? runtime?.pid;
		const env = managed ? (record?.env ?? account.env) : account.env;
		return {
			id: account.id,
			name: account.name,
			...(account.colorSlot === undefined
				? {}
				: { colorSlot: account.colorSlot }),
			driver: account.driver,
			port:
				account.driver === "opencode"
					? (runtime?.port ?? account.port ?? 0)
					: 0,
			managed,
			...(managed && pid !== undefined
				? {
						pid,
						...(runtime?.version === undefined
							? {}
							: { version: runtime.version }),
					}
				: {}),
			...(managed && record?.processIdentity !== undefined
				? { processIdentity: record.processIdentity }
				: {}),
			...(managed && record?.processStopped ? { processStopped: true } : {}),
			...(env === undefined ? {} : { env: { ...env } }),
			...observedProcessEntry(state, account.id, managed),
			...(!managed && Option.isSome(HashMap.get(state.externalUrls, account.id))
				? {
						url: Option.getOrThrow(HashMap.get(state.externalUrls, account.id)),
					}
				: {}),
			...(account.configuredFolder === undefined
				? {}
				: { configDir: account.configuredFolder }),
		};
	});
}

export function renderInstanceConfigSection(
	accounts: AccountsState,
	state: InstanceManagerState,
) {
	return {
		instances: persistedInstanceConfigs(accounts.accounts, state),
		accountDefaults: Record.getSomes(accounts.defaults),
		deletedAccounts: [...accounts.deleted],
	};
}

export const getPersistedInstanceConfigs = Effect.gen(function* () {
	const directory = yield* AccountDirectory;
	const accounts = yield* directory.snapshot;
	const state = yield* Ref.get(yield* InstanceManagerStateTag);
	return persistedInstanceConfigs(accounts.accounts, state);
}).pipe(Effect.withSpan("instance.getPersistedConfigs"));

/** Verify process health, including immediately after a managed stream loss. */
export const checkInstanceHealth = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		const healthCheck = yield* InstanceHealthCheckTag;
		const state = yield* Ref.get(stateRef);
		const instanceOpt = HashMap.get(state.instances, instanceId);
		if (Option.isNone(instanceOpt)) return;
		const instance = instanceOpt.value;
		if (
			!getProviderDriver(instance.driver ?? "opencode")?.runsOpenCodeServer ||
			(instance.managed &&
				(instance.status === "stopped" || instance.status === "unhealthy"))
		) {
			return;
		}

		const externalUrl = HashMap.get(state.externalUrls, instanceId);
		const isHealthy = yield* healthCheck.check({
			instance: {
				...instance,
				env:
					(instance.managed
						? yield* getManagedOpenCodeProcessEnv(instance.id)
						: instance.env) ?? {},
			},
			url: Option.isSome(externalUrl)
				? externalUrl.value
				: `http://localhost:${instance.port}`,
		});
		const newStatus = isHealthy ? ("healthy" as const) : ("unhealthy" as const);
		if (newStatus === instance.status) return;
		const now = yield* Clock.currentTimeMillis;
		const changed = yield* Ref.modify(stateRef, (s) => {
			// A stop, start, removal or another health check owns the newer state.
			if (
				Option.getOrUndefined(HashMap.get(s.instances, instanceId)) !== instance
			)
				return [false, s];
			return [
				true,
				{
					...s,
					instances: HashMap.set(s.instances, instanceId, {
						...instance,
						status: newStatus,
						lastHealthCheck: now,
					}),
				},
			];
		});
		if (changed) yield* publishInstanceStatusChanged(instanceId);
	}).pipe(
		Effect.catch(() =>
			Effect.logWarning("Health check error").pipe(
				Effect.annotateLogs("instanceId", instanceId),
			),
		),
		Effect.withSpan("instance.checkHealth"),
	);

/** Start periodic health polling; stream losses also verify through this seam. */
export const startHealthPoller = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		const fibers = yield* PollerFibersTag;
		const { instances, config } = yield* Ref.get(stateRef);
		const instance = HashMap.get(instances, instanceId);
		if (
			Option.isNone(instance) ||
			!getProviderDriver(instance.value.driver ?? "opencode")
				?.runsOpenCodeServer
		)
			return;

		yield* FiberMap.run(
			fibers,
			pollerKey(instanceId),
			Effect.repeat(
				checkInstanceHealth(instanceId),
				Schedule.spaced(Duration.millis(config.healthPollIntervalMs)),
			),
		);
	}).pipe(
		Effect.annotateLogs("instanceId", instanceId),
		Effect.withSpan("instance.startHealthPoller", {
			attributes: { instanceId },
		}),
	);

/**
 * Stop health polling for an instance.
 */
export const stopHealthPoller = (instanceId: string) =>
	Effect.gen(function* () {
		const fibers = yield* PollerFibersTag;
		yield* FiberMap.remove(fibers, pollerKey(instanceId));
	});

const stopRecordedManagedOpenCode = (record: ManagedOpenCodeRecord) =>
	Effect.tryPromise({
		try: async () => {
			if (await stopManagedOpenCode(record)) return true;
			// A recycled worker PID cannot keep a dead supervisor's record alive.
			if (
				record.processIdentity &&
				isProcessAlive(record.processIdentity.supervisorPid)
			)
				throw new ManagedOpenCodeProcessError({
					message:
						"Cannot verify OpenCode ownership; retaining its recovery record",
				});
			return (
				record.processIdentity !== undefined ||
				record.pid === undefined ||
				!isProcessAlive(record.pid)
			);
		},
		catch: (cause) => cause,
	});

const markManagedInstanceHealthy = (
	instance: OpenCodeInstance,
	processState: ManagedOpenCodeRecord & { pid: number },
) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const { env, processIdentity: _identity, ...visible } = processState;
		yield* updatePersistedInstanceState((state) => ({
			...state,
			instances: HashMap.modify(state.instances, instance.id, (current) => ({
				...current,
				...visible,
				...(env !== undefined ? { env: publicManagedOpenCodeEnv(env) } : {}),
				status: "healthy" as const,
				lastHealthCheck: now,
			})),
			externalUrls: HashMap.remove(state.externalUrls, instance.id),
			managedProcesses: HashMap.set(
				state.managedProcesses ?? HashMap.empty(),
				instance.id,
				processState,
			),
		}));
		yield* publishInstanceStatusChanged(instance.id);
	});

const markManagedInstanceUnhealthy = (
	instance: OpenCodeInstance,
	cause: unknown,
) =>
	Effect.gen(function* () {
		const ref = yield* InstanceManagerStateTag;
		yield* Ref.update(ref, (state) => ({
			...state,
			instances: HashMap.modify(state.instances, instance.id, (current) => ({
				...current,
				status: "unhealthy" as const,
			})),
		}));
		const message = cause instanceof Error ? cause.message : String(cause);
		yield* publishInstanceStatusChanged(instance.id);
		yield* publishInstanceError(instance.id, message);
		yield* Effect.logWarning(
			`Failed to start managed OpenCode for instance ${instance.id}: ${message}`,
		);
	});

/** The spawn env adds the worktree plugin to the user's OpenCode config. */
const managedOpenCodeSpawnEnv = (
	env: Readonly<Record<string, string>>,
	socketPath: string,
	instanceId: string,
) =>
	Effect.gen(function* () {
		const compiledPlugin = new URL(
			"../../../provider/opencode-worktree-plugin.js",
			import.meta.url,
		);
		const plugin = existsSync(compiledPlugin)
			? compiledPlugin
			: new URL(
					"../../../provider/opencode-worktree-plugin.ts",
					import.meta.url,
				);
		const daemonConfig = yield* Effect.serviceOption(DaemonSettings);
		const settings: Partial<DaemonSettings> = Option.isSome(daemonConfig)
			? yield* daemonConfig.value.get
			: {};
		const content =
			env["OPENCODE_CONFIG_CONTENT"] ?? process.env["OPENCODE_CONFIG_CONTENT"];
		const config = yield* Effect.try({
			try: (): unknown => (content ? JSON.parse(content) : {}),
			catch: () =>
				new ManagedOpenCodeProcessError({
					message: "OPENCODE_CONFIG_CONTENT must be valid JSON",
				}),
		});
		if (
			!isRecord(config) ||
			(config["plugin"] !== undefined && !Array.isArray(config["plugin"]))
		)
			return yield* new ManagedOpenCodeProcessError({
				message:
					"OPENCODE_CONFIG_CONTENT must be an object with a plugin array",
			});
		return {
			...env,
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				...config,
				snapshot: false,
				plugin: [...(config["plugin"] ?? []), plugin.href],
			}),
			CONDUIT_DAEMON_SOCKET: socketPath,
			CONDUIT_OPENCODE_INSTANCE_ID: instanceId,
			CONDUIT_OPENCODE_WORKTREE_PLUGIN: plugin.href,
			// The plugin declares the switched-on conduit tools as OpenCode starts; the daemon
			// reads the switches again for every call.
			CONDUIT_PAGE_TOOLS: String(settings.pageTools !== false),
			CONDUIT_BROWSER_TOOLS: String(settings.browserTools !== false),
			CONDUIT_SESSION_TOOLS: String(settings.sessionTools === true),
		};
	});

const startManagedOpenCodeServer = (
	instance: OpenCodeInstance,
	configDir: string,
	socketPath: string,
	adoptOnly: boolean,
) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const ref = yield* InstanceManagerStateTag;
			let owned: ManagedOpenCodeRecord | undefined;
			let previous: ManagedOpenCodeRecord | undefined;
			let retryOnFreshPort = false;
			return yield* Effect.gen(function* () {
				owned = undefined;
				previous = undefined;
				const record: ManagedOpenCodeRecord = Option.getOrElse(
					HashMap.get(
						(yield* Ref.get(ref)).managedProcesses ?? HashMap.empty(),
						instance.id,
					),
					() => instance,
				);
				previous = record;
				const reusable = yield* Effect.tryPromise({
					try: () => canReuseManagedOpenCode(record),
					catch: (cause) => cause,
				});
				if (reusable && record.pid !== undefined) {
					const identity = yield* Effect.tryPromise({
						try: () => inspectManagedOpenCodeProcess(record.processIdentity),
						catch: (cause) => cause,
					});
					if (!identity?.running || !identity.listening)
						return yield* new ManagedOpenCodeProcessError({
							message: "OpenCode ownership changed during recovery",
						});
					const health = yield* Effect.tryPromise({
						try: () => probeOpenCodeHealth(record.port, record.env),
						catch: (cause) => cause,
					});
					if (!health)
						return yield* new ManagedOpenCodeProcessError({
							message: "OpenCode became unhealthy during recovery",
						});
					owned = { ...record, pid: identity.pid, ...health };
					yield* markManagedInstanceHealthy(instance, {
						...record,
						pid: identity.pid,
						...health,
					});
					return owned;
				}
				// Startup only re-adopts; anything else waits for first use.
				if (adoptOnly) return null;
				// An authenticated supervisor can safely terminate its original
				// group even if the recorded worker PID is stale or corrupted.
				const original = yield* Effect.tryPromise({
					try: () => inspectManagedOpenCodeProcess(record.processIdentity),
					catch: (cause) => cause,
				});
				if (original) {
					yield* stopRecordedManagedOpenCode({ ...record, pid: original.pid });
				} else if (record.processIdentity) {
					yield* stopRecordedManagedOpenCode(record);
				}
				// A stale PID may belong to another program. Do not signal it, and
				// use a fresh port when replacing an invalid recorded process.
				const port = yield* Effect.tryPromise({
					try: () =>
						availableOpenCodePort(
							retryOnFreshPort || record.pid !== undefined ? 0 : instance.port,
						),
					catch: (cause) => cause,
				});
				const env = managedOpenCodeEnv(record.env ?? instance.env);
				const spawnEnv = yield* managedOpenCodeSpawnEnv(
					env,
					socketPath,
					instance.id,
				);
				yield* updatePersistedInstanceState((state) => ({
					...state,
					instances: HashMap.modify(state.instances, instance.id, (current) => {
						const { pid: _pid, version: _version, ...rest } = current;
						return {
							...rest,
							port,
							env: publicManagedOpenCodeEnv(env),
							...(retryOnFreshPort ? { status: "starting" as const } : {}),
						};
					}),
					managedProcesses: HashMap.set(
						state.managedProcesses ?? HashMap.empty(),
						instance.id,
						{ port, env },
					),
				}));
				if (retryOnFreshPort) yield* publishInstanceStatusChanged(instance.id);
				const spawned = yield* Effect.tryPromise({
					try: () =>
						spawnManagedOpenCode(instance.id, port, spawnEnv, configDir),
					catch: (cause) => cause,
				});
				owned = {
					port,
					env,
					pid: spawned.pid,
					processIdentity: spawned.processIdentity,
				};
				yield* updatePersistedInstanceState((state) => ({
					...state,
					instances: HashMap.modify(
						state.instances,
						instance.id,
						(current) => ({ ...current, pid: spawned.pid }),
					),
					managedProcesses: HashMap.set(
						state.managedProcesses ?? HashMap.empty(),
						instance.id,
						{
							port,
							env,
							pid: spawned.pid,
							processIdentity: spawned.processIdentity,
						},
					),
				}));
				// Record identity before readiness, so a crash during startup can
				// still rediscover the detached child.
				yield* Effect.tryPromise({
					try: () => commitManagedOpenCodeSpawn(spawned.process, spawned.log),
					catch: (cause) => cause,
				});
				const health = yield* Effect.tryPromise({
					try: (signal) =>
						waitForOpenCodeHealth(
							{
								port,
								env,
								processIdentity: spawned.processIdentity,
								log: spawned.log,
							},
							spawned.process,
							signal,
						),
					catch: (cause) => cause,
				});
				yield* markManagedInstanceHealthy(instance, {
					port,
					env,
					processIdentity: spawned.processIdentity,
					...health,
				});
				return {
					port,
					env,
					processIdentity: spawned.processIdentity,
					...health,
				};
			}).pipe(
				Effect.catch((cause) =>
					Effect.gen(function* () {
						let released = true;
						if (owned) {
							const record = owned;
							released = yield* stopRecordedManagedOpenCode(record).pipe(
								Effect.catch((error) =>
									Effect.logWarning(
										"Retaining failed-start OpenCode ownership",
										error,
									).pipe(Effect.as(false)),
								),
							);
						}
						yield* markManagedInstanceUnhealthy(instance, cause);
						if (owned && released) {
							const { port, env } = owned;
							yield* updatePersistedInstanceState((state) => ({
								...state,
								instances: HashMap.modify(
									state.instances,
									instance.id,
									(current) => {
										const { pid: _pid, version: _version, ...rest } = current;
										return rest;
									},
								),
								managedProcesses: HashMap.set(
									state.managedProcesses ?? HashMap.empty(),
									instance.id,
									{
										port,
										...(env !== undefined ? { env } : {}),
										processStopped: true,
									},
								),
							})).pipe(
								Effect.tapError((error) =>
									Effect.logError(
										"Failed to persist OpenCode startup recovery state",
										error,
									),
								),
							);
						}
						if (cause instanceof ConfigWriteError)
							return yield* Effect.fail(cause);
						if (
							released &&
							!retryOnFreshPort &&
							cause instanceof ManagedOpenCodeProcessError &&
							cause.portConflict
						) {
							// Retry only after cleanup has released the failed generation.
							retryOnFreshPort = true;
							return yield* Effect.fail(cause);
						}
						return !released
							? (owned ?? null)
							: !owned && previous?.processIdentity
								? previous
								: null;
					}),
				),
				Effect.retry({
					times: 1,
					while: (cause) =>
						cause instanceof ManagedOpenCodeProcessError &&
						cause.portConflict === true,
				}),
			);
		}).pipe(
			Effect.catch((cause) =>
				cause instanceof ConfigWriteError
					? Effect.fail(cause)
					: Effect.logError(
							`Managed OpenCode startup failed for ${instance.id}`,
							cause,
						).pipe(Effect.as(null)),
			),
		),
		(record) =>
			Effect.gen(function* () {
				if (record === null) return;
				const ref = yield* InstanceManagerStateTag;
				const state = yield* Ref.get(ref);
				const registered = HashMap.get(state.instances, instance.id);
				const current = HashMap.get(
					state.managedProcesses ?? HashMap.empty(),
					instance.id,
				);
				const sameGeneration =
					Option.isSome(current) &&
					current.value.processIdentity?.token ===
						record.processIdentity?.token;
				if (
					!state.stopManagedProcesses &&
					Option.isSome(registered) &&
					registered.value.managed &&
					getProviderDriver(registered.value.driver ?? "opencode")
						?.runsOpenCodeServer &&
					sameGeneration
				)
					return;
				// Successful spawn or authenticated adoption establishes group
				// ownership. Explicit stop must work even if its API later hangs.
				yield* stopRecordedManagedOpenCode(record);
				yield* updatePersistedInstanceState((state) => {
					const processes = state.managedProcesses ?? HashMap.empty();
					const current = HashMap.get(processes, instance.id);
					if (
						Option.isNone(current) ||
						current.value.processIdentity?.token !==
							record.processIdentity?.token
					)
						return state;
					return {
						...state,
						instances: HashMap.modify(
							state.instances,
							instance.id,
							(current) => {
								const { pid: _pid, version: _version, ...rest } = current;
								return { ...rest, status: "stopped" as const };
							},
						),
						managedProcesses: HashMap.set(processes, instance.id, {
							port: record.port,
							...(record.env !== undefined ? { env: record.env } : {}),
							processStopped: true,
						}),
					};
				});
			}).pipe(
				Effect.catch((cause) =>
					Effect.logError(
						`Managed OpenCode cleanup failed for ${instance.id}`,
						cause,
					),
				),
			),
	);

export const requestManagedOpenCodeShutdown = Effect.gen(function* () {
	const ref = yield* InstanceManagerStateTag;
	yield* Ref.update(ref, (state) => ({ ...state, stopManagedProcesses: true }));
});

export const ManagedOpenCodeLifecycleLive = (configDir: string) =>
	Layer.effect(
		ManagedOpenCodeLifecycleTag,
		Effect.gen(function* () {
			const scope = yield* Effect.scope;
			const daemonState = yield* Effect.serviceOption(DaemonStateTag);
			const socketPath = Option.isSome(daemonState)
				? (yield* Ref.get(daemonState.value)).socketPath
				: `${configDir}/relay.sock`;
			const context = yield* Effect.context<
				| InstanceManagerStateTag
				| AccountDirectory
				| InstanceConfigWriteLockTag
				| DaemonConfigFile
				| DaemonEventBusTag
			>();
			const semaphore = yield* Semaphore.make(1);
			const start = (instance: OpenCodeInstance, adoptOnly: boolean) =>
				startManagedOpenCodeServer(
					instance,
					configDir,
					socketPath,
					adoptOnly,
				).pipe(
					// RPC scopes end after each request; ownership lasts with the daemon.
					Scope.provide(scope),
					Effect.provide(context),
					Effect.asVoid,
				);
			// Re-adopt managed survivors; nothing spawns here. Named external
			// servers are polled because a named default is used only while
			// healthy. "opencode" needs no health to be chosen, so it stays quiet
			// until first use.
			const state = yield* Ref.get(yield* InstanceManagerStateTag);
			yield* Effect.forEach(
				HashMap.values(state.instances),
				(instance) =>
					getProviderDriver(instance.driver ?? "opencode")?.runsOpenCodeServer
						? instance.managed
							? semaphore.withPermits(1)(start(instance, true))
							: instance.id === MANAGED_OPENCODE_ACCOUNT_ID
								? Effect.void
								: startHealthPoller(instance.id)
						: Effect.void,
				{ concurrency: 1, discard: true },
			);
			return {
				start: (instance: OpenCodeInstance) => start(instance, false),
				withLock: semaphore.withPermits(1),
			};
		}).pipe(Effect.withSpan("instance.adoptManagedOpenCodeServers")),
	);

/**
 * Schedule a restart for an unhealthy instance with exponential backoff.
 * Rate-limited by maxRestartsPerWindow. On exceed, marks instance
 * "stopped" and publishes InstanceError via DaemonEventBusTag, and returns
 * undefined; otherwise returns the fiber that waits out the backoff and
 * starts the instance again.
 */
export const scheduleRestart = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		const fibers = yield* PollerFibersTag;
		const { config } = yield* Ref.get(stateRef);

		const now = yield* Clock.currentTimeMillis;

		// Check restart rate limit
		const state = yield* Ref.get(stateRef);
		const instance = HashMap.get(state.instances, instanceId);
		if (
			Option.isNone(instance) ||
			!getProviderDriver(instance.value.driver ?? "opencode")
				?.runsOpenCodeServer
		) {
			return undefined;
		}
		const timestamps = Option.getOrElse(
			HashMap.get(state.restartTimestamps, instanceId),
			() => [] as ReadonlyArray<number>,
		);
		const recentRestarts = timestamps.filter(
			(t) => now - t < config.restartWindowMs,
		);

		if (recentRestarts.length >= config.maxRestartsPerWindow) {
			// Give up — publish the terminal process status as well as the error.
			yield* Ref.update(stateRef, (s) => ({
				...s,
				instances: HashMap.modify(s.instances, instanceId, (inst) => ({
					...inst,
					status: "stopped" as const,
				})),
			}));
			yield* publishInstanceStatusChanged(instanceId);
			yield* publishInstanceError(
				instanceId,
				`Crashed ${recentRestarts.length} times in ${config.restartWindowMs / 1000}s — giving up`,
			);
			yield* Effect.logWarning("Restart limit exceeded, marking stopped").pipe(
				Effect.annotateLogs("instanceId", instanceId),
			);
			return undefined;
		}

		// Record timestamp
		yield* Ref.update(stateRef, (s) => ({
			...s,
			restartTimestamps: HashMap.set(s.restartTimestamps, instanceId, [
				...recentRestarts,
				now,
			]),
		}));

		// Exponential backoff: 1s * 2^attempts, capped at 30s
		const backoffMs = Math.min(1000 * 2 ** recentRestarts.length, 30_000);

		// Fork restart fiber
		return yield* FiberMap.run(
			fibers,
			restartKey(instanceId),
			Effect.gen(function* () {
				yield* Effect.sleep(Duration.millis(backoffMs));
				// Re-check instance still exists and is still unhealthy
				const current = yield* Ref.get(stateRef);
				const instOpt = HashMap.get(current.instances, instanceId);
				if (Option.isNone(instOpt)) return;
				if (instOpt.value.status !== "unhealthy") return;
				yield* restartInstance(instanceId);
				yield* startInstance(instanceId);
			}),
		);
	}).pipe(
		Effect.annotateLogs("instanceId", instanceId),
		Effect.withSpan("instance.scheduleRestart", {
			attributes: { instanceId },
		}),
	);

/**
 * Restart an instance by resetting its status to "starting" and publishing
 * a status change event. The actual process spawn is handled by the caller
 * (daemon-main or tests provide the spawn mechanism).
 */
export const restartInstance = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		const state = yield* Ref.get(stateRef);
		const instOpt = HashMap.get(state.instances, instanceId);
		if (Option.isNone(instOpt)) return;
		if (
			!getProviderDriver(instOpt.value.driver ?? "opencode")?.runsOpenCodeServer
		)
			return;

		yield* Ref.update(stateRef, (s) => ({
			...s,
			instances: HashMap.modify(s.instances, instanceId, (inst) => ({
				...inst,
				status: "starting" as const,
				restartCount: inst.restartCount + 1,
			})),
		}));
		yield* publishInstanceStatusChanged(instanceId);
		yield* Effect.logInfo("Restarting instance").pipe(
			Effect.annotateLogs("instanceId", instanceId),
		);
	});

/**
 * Cancel both poller and restart fibers for an instance.
 */
export const cancelInstanceFibers = (instanceId: string) =>
	Effect.gen(function* () {
		const fibers = yield* PollerFibersTag;
		yield* FiberMap.remove(fibers, pollerKey(instanceId));
		yield* FiberMap.remove(fibers, restartKey(instanceId));
	});

/**
 * Start an instance in the daemon's scope and begin health polling.
 */
export const startInstance = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		let state = yield* Ref.get(stateRef);
		let instance = HashMap.get(state.instances, instanceId);
		if (
			Option.isSome(instance) &&
			!getProviderDriver(instance.value.driver ?? "opencode")
				?.runsOpenCodeServer
		)
			return;
		const lifecycle = yield* Effect.serviceOption(ManagedOpenCodeLifecycleTag);
		if (
			Option.isSome(instance) &&
			instance.value.managed &&
			instance.value.status === "healthy" &&
			Option.isSome(lifecycle)
		)
			return;
		const { smartDefaultUrl } = state;
		if (
			smartDefaultUrl !== undefined &&
			instanceId === MANAGED_OPENCODE_ACCOUNT_ID &&
			Option.isSome(instance)
		) {
			const current = instance.value;
			const record = HashMap.get(
				state.managedProcesses ?? HashMap.empty(),
				instanceId,
			);
			const url = HashMap.get(state.externalUrls, instanceId);
			const resolved = yield* resolveSmartDefaultInstance(
				{
					...Option.getOrUndefined(record),
					id: current.id,
					name: current.name,
					port: current.port,
					managed: current.managed,
					...(Option.isSome(url) ? { url: url.value } : {}),
					...(current.managed
						? {}
						: current.env !== undefined
							? { env: current.env }
							: {}),
				},
				smartDefaultUrl,
			);
			const seeded = buildInstanceManagerState(undefined, [resolved]);
			const selected = Option.getOrThrow(
				HashMap.get(seeded.instances, instanceId),
			);
			const {
				status: _status,
				restartCount: _restarts,
				createdAt: _created,
				...selectedConfig
			} = selected;
			const take = <V>(
				from: HashMap.HashMap<string, V>,
				into: HashMap.HashMap<string, V>,
			) =>
				Option.match(HashMap.get(from, instanceId), {
					onNone: () => HashMap.remove(into, instanceId),
					onSome: (value) => HashMap.set(into, instanceId, value),
				});
			state = yield* updatePersistedInstanceState(
				({ smartDefaultUrl: _resolved, ...s }) => ({
					...s,
					instances: HashMap.modify(s.instances, instanceId, (current) => {
						const {
							env: _env,
							url: _url,
							pid: _pid,
							version: _version,
							configDir: _folder,
							...runtime
						} = current;
						return { ...runtime, ...selectedConfig };
					}),
					externalUrls: take(seeded.externalUrls, s.externalUrls),
					managedProcesses: take(
						seeded.managedProcesses ?? HashMap.empty(),
						s.managedProcesses ?? HashMap.empty(),
					),
				}),
			);
			instance = HashMap.get(state.instances, instanceId);
		}
		yield* Ref.update(stateRef, (s) => ({
			...s,
			instances: HashMap.modify(s.instances, instanceId, (inst) => ({
				...inst,
				status: "starting" as const,
			})),
		}));
		yield* publishInstanceStatusChanged(instanceId);
		if (
			Option.isSome(instance) &&
			instance.value.managed &&
			Option.isSome(lifecycle)
		) {
			yield* lifecycle.value.start(instance.value);
		}
		yield* startHealthPoller(instanceId);
	}).pipe(
		withManagedOpenCodeLock,
		Effect.annotateLogs("instanceId", instanceId),
		Effect.withSpan("instance.start"),
	);

/**
 * Stop an instance and report whether its recorded managed process is gone.
 */
export const stopInstance = (instanceId: string) =>
	Effect.gen(function* () {
		const stateRef = yield* InstanceManagerStateTag;
		const state = yield* Ref.get(stateRef);
		const instance = HashMap.get(state.instances, instanceId);
		if (
			Option.isSome(instance) &&
			!getProviderDriver(instance.value.driver ?? "opencode")
				?.runsOpenCodeServer
		)
			return false;
		yield* cancelInstanceFibers(instanceId);
		const record = HashMap.get(
			state.managedProcesses ?? HashMap.empty(),
			instanceId,
		);
		const terminated = Option.isSome(record)
			? yield* stopRecordedManagedOpenCode(record.value)
			: false;
		yield* updatePersistedInstanceState((s) => ({
			...s,
			instances: HashMap.modify(s.instances, instanceId, (inst) => {
				const { pid: _pid, version: _version, ...rest } = inst;
				return { ...rest, status: "stopped" as const };
			}),
			managedProcesses: Option.isSome(record)
				? HashMap.set(s.managedProcesses ?? HashMap.empty(), instanceId, {
						port: record.value.port,
						...(record.value.env !== undefined
							? { env: record.value.env }
							: {}),
					})
				: (s.managedProcesses ?? HashMap.empty()),
		}));
		yield* publishInstanceStatusChanged(instanceId);
		return terminated && Option.isSome(instance) && instance.value.managed;
	}).pipe(
		withManagedOpenCodeLock,
		Effect.annotateLogs("instanceId", instanceId),
		Effect.withSpan("instance.stop"),
	);

/** Account edits use the directory; runtime-only status remains with OpenCode. */
export const updateInstance = (
	instanceId: string,
	updates: Extract<AccountChange, { _tag: "Update" }>["updates"] & {
		readonly status?: OpenCodeInstance["status"] | undefined;
	},
) =>
	Effect.gen(function* () {
		const { status, ...metadata } = updates;
		if (Object.keys(metadata).length > 0)
			yield* applyAccountChange({
				_tag: "Update",
				id: instanceId,
				updates: metadata,
			});
		if (status !== undefined)
			yield* Ref.update(yield* InstanceManagerStateTag, (state) => ({
				...state,
				instances: HashMap.modify(state.instances, instanceId, (instance) => ({
					...instance,
					status,
				})),
			}));
	});

/**
 * Get the external URL for an instance (using the daemon's public host).
 * Returns null if the instance is not found.
 */
export const getExternalUrl = (instanceId: string, daemonHost: string) =>
	getInstance(instanceId).pipe(
		Effect.map((inst) =>
			getProviderDriver(inst.driver ?? "opencode")?.runsOpenCodeServer
				? `http://${daemonHost}:${inst.port}`
				: null,
		),
		Effect.catchTag("InstanceNotFound", () => Effect.succeed(null)),
	);

/**
 * Get the localhost URL for an instance.
 * Returns null if the instance is not found.
 */
export const getInstanceUrl = (instanceId: string) =>
	Effect.gen(function* () {
		const ref = yield* InstanceManagerStateTag;
		const state = yield* Ref.get(ref);
		const inst = HashMap.get(state.instances, instanceId);
		if (Option.isNone(inst)) {
			return yield* instanceNotFound(instanceId);
		}
		if (!getProviderDriver(inst.value.driver ?? "opencode")?.runsOpenCodeServer)
			return null;
		const externalUrl = HashMap.get(state.externalUrls, instanceId);
		if (Option.isSome(externalUrl)) {
			return externalUrl.value;
		}
		return `http://localhost:${inst.value.port}`;
	}).pipe(
		Effect.catchTag("InstanceNotFound", () => Effect.succeed(null)),
		Effect.withSpan("instance.getInstanceUrl"),
	);
