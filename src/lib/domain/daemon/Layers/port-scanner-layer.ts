import { Context, type Duration, Effect, Layer, Ref, Schedule } from "effect";

export interface PortScannerConfig {
	probeFn: (port: number) => Effect.Effect<boolean>;
	portRange: [number, number];
	scanInterval: Duration.Input;
	removalThreshold: number; // Consecutive failures before removal
	onDiscovered: (port: number) => Effect.Effect<void>;
	onLost: (port: number) => Effect.Effect<void>;
	excludedPorts?: Set<number>;
	getExcludedPorts?: () => Effect.Effect<ReadonlySet<number>>;
	onScan?: (result: PortScanResult) => Effect.Effect<void>;
}

export interface PortScanResult {
	readonly discovered: number[];
	readonly lost: number[];
	readonly active: number[];
}

interface PortScannerService {
	getKnownPorts: () => Effect.Effect<Set<number>>;
	scanNow: () => Effect.Effect<PortScanResult>;
}

export class PortScannerTag extends Context.Service<
	PortScannerTag,
	PortScannerService
>()("PortScanner") {}

interface ScanState {
	knownPorts: Set<number>;
	failureCounts: Map<number, number>;
}

/** One scan: the state it started from, the state it builds, and what it reports. */
interface ScanPass {
	readonly config: PortScannerConfig;
	readonly before: ScanState;
	readonly after: ScanState;
	readonly result: PortScanResult;
}

/** The configured range minus the static and the current dynamic exclusions. */
const portsToProbe = (config: PortScannerConfig) =>
	Effect.gen(function* () {
		const [start, end] = config.portRange;
		const excluded = new Set(config.excludedPorts ?? []);
		if (config.getExcludedPorts != null) {
			for (const port of yield* config.getExcludedPorts()) excluded.add(port);
		}
		return Array.from({ length: end - start + 1 }, (_, i) => start + i).filter(
			(p) => !excluded.has(p),
		);
	});

const probe = (config: PortScannerConfig, port: number) =>
	config.probeFn(port).pipe(
		Effect.map((alive) => ({ port, alive })),
		Effect.catch(() => Effect.succeed({ port, alive: false })),
	);

const recordAlive = (pass: ScanPass, port: number): Effect.Effect<void> => {
	pass.result.active.push(port);
	pass.after.failureCounts.delete(port);
	if (pass.before.knownPorts.has(port)) return Effect.void;
	pass.result.discovered.push(port);
	pass.after.knownPorts.add(port);
	return pass.config
		.onDiscovered(port)
		.pipe(Effect.catch((e) => Effect.logWarning("onDiscovered error", e)));
};

/** A known port is lost only after `removalThreshold` consecutive failed probes. */
const recordDead = (pass: ScanPass, port: number): Effect.Effect<void> => {
	if (!pass.before.knownPorts.has(port)) return Effect.void;
	const failures = (pass.after.failureCounts.get(port) ?? 0) + 1;
	if (failures < pass.config.removalThreshold) {
		pass.after.failureCounts.set(port, failures);
		return Effect.void;
	}
	pass.result.lost.push(port);
	pass.after.knownPorts.delete(port);
	pass.after.failureCounts.delete(port);
	return pass.config
		.onLost(port)
		.pipe(Effect.catch((e) => Effect.logWarning("onLost error", e)));
};

const runScan = (
	config: PortScannerConfig,
	state: Ref.Ref<ScanState>,
): Effect.Effect<PortScanResult> =>
	Effect.gen(function* () {
		const results = yield* Effect.forEach(
			yield* portsToProbe(config),
			(port) => probe(config, port),
			{ concurrency: 10 },
		);
		const before = yield* Ref.get(state);
		const pass: ScanPass = {
			config,
			before,
			after: {
				knownPorts: new Set(before.knownPorts),
				failureCounts: new Map(before.failureCounts),
			},
			result: { discovered: [], lost: [], active: [] },
		};
		for (const { port, alive } of results)
			yield* alive ? recordAlive(pass, port) : recordDead(pass, port);
		yield* Ref.set(state, pass.after);
		if (config.onScan != null) {
			yield* config
				.onScan(pass.result)
				.pipe(Effect.catch((e) => Effect.logWarning("onScan error", e)));
		}
		return pass.result;
	});

export const PortScannerLive = (config: PortScannerConfig) =>
	Layer.effect(
		PortScannerTag,
		Effect.gen(function* () {
			const state = yield* Ref.make<ScanState>({
				knownPorts: new Set(),
				failureCounts: new Map(),
			});

			// Background fiber — retries on unexpected errors
			yield* runScan(config, state).pipe(
				Effect.repeat(Schedule.spaced(config.scanInterval)),
				Effect.retry(
					Schedule.max([Schedule.exponential("5 seconds"), Schedule.recurs(3)]),
				),
				Effect.catch((e) =>
					Effect.logWarning("Port scanner failed after retries", e),
				),
				Effect.forkScoped,
			);

			return {
				getKnownPorts: () =>
					Ref.get(state).pipe(Effect.map((s) => new Set(s.knownPorts))),
				scanNow: () => runScan(config, state),
			};
		}),
	);
