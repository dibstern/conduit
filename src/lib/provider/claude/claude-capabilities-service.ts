import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	type Cause,
	Clock,
	Context,
	Deferred,
	Effect,
	Exit,
	HashMap,
	Layer,
	Option,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import * as Failure from "../../effect/failure-classification.js";
import { ClaudeBoundaryError } from "../event-sink-errors.js";
import type { ProviderCall } from "../types.js";
import type { ProbeResult } from "./claude-capabilities-probe.js";
import {
	type ProbeDeps,
	probeClaudeCapabilitiesEffect,
} from "./claude-capabilities-probe.js";
import {
	ClaudeConfigDirSchema,
	type ClaudeLaunchConfig,
} from "./claude-sdk-env.js";

const CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const ContextWindowOptionSchema = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	isDefault: Schema.optionalKey(Schema.Boolean),
});

const CacheFileSchema = Schema.Struct({
	version: Schema.Literal(1),
	workspaceRoot: Schema.String,
	configDir: ClaudeConfigDirSchema,
	probedAt: Schema.Number,
	result: Schema.Struct({
		models: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				providerId: Schema.String,
				resolvedModel: Schema.optionalKey(Schema.String),
				limit: Schema.optionalKey(
					Schema.Struct({
						context: Schema.optionalKey(Schema.Number),
						output: Schema.optionalKey(Schema.Number),
					}),
				),
				variants: Schema.optionalKey(
					Schema.Record(
						Schema.String,
						Schema.Record(Schema.String, Schema.Unknown),
					),
				),
				routingOptions: Schema.optionalKey(
					Schema.Array(ContextWindowOptionSchema),
				),
				contextWindowOptions: Schema.optionalKey(
					Schema.Array(ContextWindowOptionSchema),
				),
			}),
		),
		subscriptionType: Schema.optionalKey(Schema.String),
		commands: Schema.Array(
			Schema.Struct({
				name: Schema.String,
				description: Schema.optionalKey(Schema.String),
				args: Schema.optionalKey(Schema.String),
				source: Schema.Literals([
					"builtin",
					"user-command",
					"project-command",
					"user-skill",
					"project-skill",
					"plugin-skill",
					"sdk",
				]),
			}),
		),
		agents: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				description: Schema.optionalKey(Schema.String),
				model: Schema.optionalKey(Schema.String),
			}),
		),
	}),
});

type AssertExtends<_A extends B, B> = true;
type _CachedResultFitsProbeResult = AssertExtends<
	typeof CacheFileSchema.Type.result,
	ProbeResult
>;

const decodeCacheFile = Schema.decodeUnknownEffect(
	Schema.fromJsonString(CacheFileSchema),
);

interface CacheEntry {
	readonly expiresAt: number;
	readonly value?: ProbeResult;
	readonly inFlight?: Deferred.Deferred<ProbeResult, ClaudeBoundaryError>;
}

const instrumentCapabilityProbe = <A, E, R>(
	workspaceRoot: string,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
	const attributes = { providerId: "claude", workspaceRoot };
	return effect.pipe(
		Effect.annotateLogs(attributes),
		Effect.withSpan("claude.capabilities.probe", { attributes }),
	);
};

export interface ClaudeCapabilitiesService {
	/** Serves cached capabilities; refresh waits for a shared probe and propagates failure. */
	readonly get: (
		workspaceRoot: string,
		options?: { readonly refresh?: boolean; readonly call?: ProviderCall },
	) => Effect.Effect<ProbeResult, ClaudeBoundaryError>;
}

export class ClaudeCapabilitiesServiceTag extends Context.Service<
	ClaudeCapabilitiesServiceTag,
	ClaudeCapabilitiesService
>()("ClaudeCapabilitiesService") {}

export interface ClaudeCapabilitiesServiceDeps {
	readonly forkRefresh?: (effect: Effect.Effect<void>) => Effect.Effect<void>;
	readonly launchConfig: () => ClaudeLaunchConfig;
	readonly queryFactory?: ProbeDeps["queryFactory"];
	readonly ttlMs?: number;
	readonly cacheDir?: string;
}

interface CacheState {
	readonly cacheRef: Ref.Ref<HashMap.HashMap<string, CacheEntry>>;
	readonly lock: Semaphore.Semaphore;
	readonly deps: ClaudeCapabilitiesServiceDeps;
	readonly ttlMs: number;
}

/** One `get`: the launch its probe runs under and where its result is cached. */
interface ProbeRequest {
	readonly workspaceRoot: string;
	readonly refresh: boolean;
	readonly call: ProviderCall | undefined;
	readonly launch: ClaudeLaunchConfig;
	readonly configPath: string;
	readonly key: string;
	readonly file: string | undefined;
}

type InFlightProbe = Deferred.Deferred<ProbeResult, ClaudeBoundaryError>;

type Lookup =
	| { readonly _tag: "Cached"; readonly value: ProbeResult }
	| { readonly _tag: "InFlight"; readonly inFlight: InFlightProbe }
	| {
			readonly _tag: "Probe";
			readonly inFlight: InFlightProbe;
			readonly staleValue: ProbeResult | undefined;
	  };

const probeFailure = (cause: unknown) =>
	new ClaudeBoundaryError({ operation: "probeCapabilities", cause });

const resolveLaunch = (
	deps: ClaudeCapabilitiesServiceDeps,
	call: ProviderCall | undefined,
): Effect.Effect<ClaudeLaunchConfig, ClaudeBoundaryError> =>
	Effect.try({
		try: () =>
			call?.account.driver === "claude"
				? { configDir: call.account.folder, folderSource: "account" as const }
				: deps.launchConfig(),
		catch: probeFailure,
	});

const cacheIdentity = (
	workspaceRoot: string,
	launch: ClaudeLaunchConfig,
	configPath: string,
	call: ProviderCall | undefined,
): string =>
	[
		launch.configDir._tag,
		configPath,
		workspaceRoot,
		...(call
			? [
					JSON.stringify([
						call.projectId,
						call.account.id,
						Object.entries(call.account.env ?? {}).sort(),
						call.extraFolders,
					]),
				]
			: []),
	].join("\0");

const makeProbeRequest = (
	deps: ClaudeCapabilitiesServiceDeps,
	workspaceRoot: string,
	options: Parameters<ClaudeCapabilitiesService["get"]>[1],
): Effect.Effect<ProbeRequest, ClaudeBoundaryError> =>
	Effect.map(resolveLaunch(deps, options?.call), (launch) => {
		const call = options?.call;
		const configPath = resolve(workspaceRoot, launch.configDir.path);
		const identity = cacheIdentity(workspaceRoot, launch, configPath, call);
		return {
			workspaceRoot,
			refresh: options?.refresh === true,
			call,
			launch,
			configPath,
			key: call
				? `${identity}\0${JSON.stringify(Object.entries(call.shellEnv).sort())}`
				: identity,
			// The file only seeds a restart, which refreshes it under its own env. Every
			// shell sets values like STARSHIP_SESSION_KEY, so naming it by the env missed
			// on each new dev:all and held the first catalog reads on a cold probe.
			file:
				deps.cacheDir === undefined
					? undefined
					: join(
							deps.cacheDir,
							`${createHash("sha256").update(identity).digest("hex")}.json`,
						),
		};
	});

const readPersisted = (
	request: ProbeRequest,
	file: string,
): Effect.Effect<Option.Option<ProbeResult>> =>
	Effect.tryPromise(() => readFile(file, "utf8")).pipe(
		Effect.flatMap(decodeCacheFile),
		Effect.option,
		Effect.map((persisted) =>
			Option.map(
				Option.filter(
					persisted,
					(entry) =>
						entry.workspaceRoot === request.workspaceRoot &&
						entry.configDir._tag === request.launch.configDir._tag &&
						resolve(request.workspaceRoot, entry.configDir.path) ===
							request.configPath,
				),
				(entry) => entry.result,
			),
		),
	);

const loadEntry = (
	state: CacheState,
	request: ProbeRequest,
): Effect.Effect<{
	readonly existing: CacheEntry | undefined;
	readonly fromDisk: boolean;
}> =>
	Effect.gen(function* () {
		const cache = yield* Ref.get(state.cacheRef);
		const existing = Option.getOrUndefined(HashMap.get(cache, request.key));
		if (existing !== undefined || request.file === undefined) {
			return { existing, fromDisk: false };
		}
		const persisted = yield* readPersisted(request, request.file);
		if (Option.isNone(persisted)) return { existing, fromDisk: false };
		// Always stale: a daemon restart is how users pick up new plugins and
		// conduit changes, so it must refresh.
		const seeded = { value: persisted.value, expiresAt: 0 };
		yield* Ref.update(state.cacheRef, (entries) =>
			HashMap.set(entries, request.key, seeded),
		);
		return { existing: seeded, fromDisk: true };
	});

const cacheSpanLabel = (
	refresh: boolean,
	fromDisk: boolean,
	existing: CacheEntry | undefined,
	now: number,
): string => {
	if (refresh) return "refresh";
	if (fromDisk) return "disk";
	if (!existing?.value) return "miss";
	return existing.expiresAt > now ? "fresh" : "stale";
};

const reuseEntry = (
	refresh: boolean,
	existing: CacheEntry | undefined,
	now: number,
): Lookup | undefined => {
	if (
		!refresh &&
		existing?.value &&
		(existing.expiresAt > now || existing.inFlight)
	) {
		return { _tag: "Cached", value: existing.value };
	}
	if (existing?.inFlight) {
		return { _tag: "InFlight", inFlight: existing.inFlight };
	}
	return undefined;
};

const lookupEntry = (
	state: CacheState,
	request: ProbeRequest,
): Effect.Effect<Lookup> =>
	state.lock.withPermits(1)(
		Effect.gen(function* () {
			const { existing, fromDisk } = yield* loadEntry(state, request);
			const now = yield* Clock.currentTimeMillis;
			yield* Effect.annotateCurrentSpan(
				"cache",
				cacheSpanLabel(request.refresh, fromDisk, existing, now),
			);
			const reused = reuseEntry(request.refresh, existing, now);
			if (reused !== undefined) return reused;
			const inFlight = yield* Deferred.make<ProbeResult, ClaudeBoundaryError>();
			yield* Ref.update(state.cacheRef, (cache) =>
				HashMap.set(cache, request.key, {
					...existing,
					expiresAt: existing?.expiresAt ?? 0,
					inFlight,
				}),
			);
			return { _tag: "Probe", inFlight, staleValue: existing?.value };
		}),
	);

const probeDeps = (
	deps: ClaudeCapabilitiesServiceDeps,
	request: ProbeRequest,
): ProbeDeps => ({
	workspaceRoot: request.workspaceRoot,
	...request.launch,
	...(request.call
		? {
				baseEnv: request.call.shellEnv,
				extraFolders: request.call.extraFolders,
			}
		: {}),
	...(request.call?.account.env
		? { accountEnv: request.call.account.env }
		: {}),
	...(deps.queryFactory ? { queryFactory: deps.queryFactory } : {}),
});

// An empty catalogue means the probe found nothing; keep the last one, which
// is what the next start serves while it refreshes.
const persistCapabilities = (
	request: ProbeRequest,
	value: ProbeResult,
	probedAt: number,
): Effect.Effect<void> => {
	const file = request.file;
	if (file === undefined || value.models.length === 0) return Effect.void;
	return Effect.tryPromise(async () => {
		await mkdir(dirname(file), { recursive: true });
		const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(
			temp,
			JSON.stringify({
				version: 1,
				workspaceRoot: request.workspaceRoot,
				configDir: request.launch.configDir,
				probedAt,
				result: value,
			}),
		);
		await rename(temp, file);
	}).pipe(
		Effect.catch((cause) =>
			Effect.logWarning("Failed to persist Claude capabilities", cause),
		),
	);
};

const recordProbeSuccess = (
	state: CacheState,
	request: ProbeRequest,
	inFlight: InFlightProbe,
	value: ProbeResult,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const probedAt = yield* Clock.currentTimeMillis;
		yield* Ref.update(state.cacheRef, (cache) =>
			HashMap.set(cache, request.key, {
				value,
				expiresAt: probedAt + state.ttlMs,
			}),
		);
		yield* persistCapabilities(request, value, probedAt);
		yield* Deferred.succeed(inFlight, value);
	});

const recordProbeFailure = (
	state: CacheState,
	request: ProbeRequest,
	{ inFlight, staleValue }: Extract<Lookup, { _tag: "Probe" }>,
	cause: Cause.Cause<ClaudeBoundaryError>,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const error = Option.getOrElse(Failure.firstFailure(cause), () =>
			probeFailure(Failure.squashCause(cause)),
		);
		const failedAt = yield* Clock.currentTimeMillis;
		yield* Ref.update(state.cacheRef, (cache) => {
			const current = Option.getOrUndefined(HashMap.get(cache, request.key));
			if (current?.inFlight !== inFlight) return cache;
			return staleValue
				? HashMap.set(cache, request.key, {
						value: staleValue,
						expiresAt: failedAt + state.ttlMs,
					})
				: HashMap.remove(cache, request.key);
		});
		yield* Deferred.fail(inFlight, error);
		if (staleValue) {
			yield* Effect.logWarning("Failed to refresh Claude capabilities", error);
		}
	});

const refreshInBackground = (
	deps: ClaudeCapabilitiesServiceDeps,
	workspaceRoot: string,
	probe: Effect.Effect<ProbeResult, ClaudeBoundaryError>,
): Effect.Effect<void> => {
	// The service has no Scope; the daemon refresh is bounded by the probe's own abort.
	const refresh = probe.pipe(
		Effect.withSpan("claude.capabilities.refresh", {
			attributes: { providerId: "claude", workspaceRoot, cache: "stale" },
		}),
		Effect.catchCause(() => Effect.void),
	);
	return deps.forkRefresh
		? deps.forkRefresh(refresh)
		: Effect.asVoid(Effect.forkDetach(refresh));
};

const getCapabilities = (
	state: CacheState,
	workspaceRoot: string,
	options: Parameters<ClaudeCapabilitiesService["get"]>[1],
): Effect.Effect<ProbeResult, ClaudeBoundaryError> =>
	instrumentCapabilityProbe(
		workspaceRoot,
		Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const request = yield* makeProbeRequest(
					state.deps,
					workspaceRoot,
					options,
				);
				const lookup = yield* lookupEntry(state, request);
				if (lookup._tag === "Cached") return lookup.value;
				if (lookup._tag === "InFlight") {
					return yield* restore(Deferred.await(lookup.inFlight));
				}
				const probe = restore(
					probeClaudeCapabilitiesEffect(probeDeps(state.deps, request)),
				).pipe(
					Effect.tap((value) =>
						recordProbeSuccess(state, request, lookup.inFlight, value),
					),
					Effect.onExit((exit) =>
						Exit.isFailure(exit)
							? recordProbeFailure(state, request, lookup, exit.cause)
							: Effect.void,
					),
				);
				if (lookup.staleValue && !request.refresh) {
					yield* refreshInBackground(state.deps, workspaceRoot, probe);
					return lookup.staleValue;
				}
				return yield* probe;
			}),
		),
	);

export const makeClaudeCapabilitiesService = (
	deps: ClaudeCapabilitiesServiceDeps,
): Effect.Effect<ClaudeCapabilitiesService> =>
	Effect.gen(function* () {
		const cacheRef = yield* Ref.make(HashMap.empty<string, CacheEntry>());
		const lock = yield* Semaphore.make(1);
		if (deps.cacheDir !== undefined) {
			const cacheDir = deps.cacheDir;
			yield* Effect.tryPromise(async () => {
				const cutoff = Date.now() - CACHE_MAX_AGE_MS;
				const files = await readdir(cacheDir, { withFileTypes: true });
				await Promise.allSettled(
					files
						.filter(
							(file) =>
								file.isFile() &&
								(file.name.endsWith(".json") || file.name.endsWith(".tmp")),
						)
						.map(async (file) => {
							const path = join(cacheDir, file.name);
							if ((await stat(path)).mtimeMs < cutoff) await unlink(path);
						}),
				);
			}).pipe(Effect.ignore, Effect.forkDetach);
		}
		const state: CacheState = {
			cacheRef,
			lock,
			deps,
			ttlMs: deps.ttlMs ?? CAPABILITY_CACHE_TTL_MS,
		};
		return {
			get: (workspaceRoot, options) =>
				getCapabilities(state, workspaceRoot, options),
		};
	});

export const ClaudeCapabilitiesServiceLive = (
	deps: ClaudeCapabilitiesServiceDeps,
): Layer.Layer<ClaudeCapabilitiesServiceTag> =>
	Layer.effect(
		ClaudeCapabilitiesServiceTag,
		makeClaudeCapabilitiesService(deps),
	);
