import { rename, writeFile } from "node:fs/promises";
import {
	createHistogram,
	type Histogram,
	monitorEventLoopDelay,
	performance,
} from "node:perf_hooks";
import { Effect } from "effect";
import * as Failure from "../effect/failure-classification.js";

const busyCodes: ReadonlySet<unknown> = new Set([
	"SQLITE_BUSY",
	"SQLITE_BUSY_SNAPSHOT",
]);
// node:sqlite exposes SQLITE_BUSY and SQLITE_BUSY_SNAPSHOT numerically.
const busyErrcodes: ReadonlySet<unknown> = new Set([5, 517]);

function isSqliteBusy(error: unknown, seen = new Set<object>()): boolean {
	if (typeof error === "string")
		return /\bSQLITE_BUSY(?:_SNAPSHOT)?\b/.test(error);
	if (typeof error !== "object" || error === null || seen.has(error))
		return false;
	seen.add(error);
	return (
		("code" in error && busyCodes.has(error.code)) ||
		("errcode" in error && busyErrcodes.has(error.errcode)) ||
		("cause" in error && isSqliteBusy(error.cause, seen))
	);
}

const ms = (ns: number) => Math.round(ns / 100_000) / 10;

// An empty histogram reads extreme values, so it reports zeros until sampled.
function histogramMs(histogram: Histogram) {
	if (!histogram.count) return { min: 0, mean: 0, p50: 0, p99: 0, max: 0 };
	return {
		min: ms(histogram.min),
		mean: ms(histogram.mean),
		p50: ms(histogram.percentile(50)),
		p99: ms(histogram.percentile(99)),
		max: ms(histogram.max),
	};
}

function makeContentionMetrics(file: string) {
	const eventLoop = monitorEventLoopDelay({ resolution: 10 });
	const permitWait = createHistogram();
	let sqliteBusy = 0;
	let pending = Promise.resolve();
	let closed = false;
	const temp = `${file}.${process.pid}.tmp`;
	const flush = () => {
		const { p50, p99, max } = histogramMs(permitWait);
		const snapshot = {
			eventLoopDelayMs: histogramMs(eventLoop),
			commitPermitWaitMs: { count: permitWait.count, p50, p99, max },
			sqliteBusy,
		};
		// Serialize writes so a periodic flush cannot replace the final snapshot.
		pending = pending
			.then(() => writeFile(temp, `${JSON.stringify(snapshot)}\n`))
			.then(() => rename(temp, file))
			.catch((error: unknown) => {
				console.error("[daemon] Contention metrics write failed:", error);
			});
		return pending;
	};
	eventLoop.enable();
	const timer = setInterval(flush, 1_000);
	timer.unref();
	const metrics = {
		withCommitPermit<A, E, R>(
			withPermit: <A, E, R>(
				effect: Effect.Effect<A, E, R>,
			) => Effect.Effect<A, E, R>,
			effect: Effect.Effect<A, E, R>,
		): Effect.Effect<A, E, R> {
			return Effect.suspend(() => {
				const requested = performance.now();
				return withPermit(
					Effect.sync(() => {
						permitWait.record(
							Math.max(1, Math.round((performance.now() - requested) * 1e6)),
						);
					}).pipe(Effect.andThen(effect)),
				).pipe(
					Effect.tapCause((cause) =>
						Effect.sync(() => {
							if (
								[...Failure.failures(cause), ...Failure.defects(cause)].some(
									(error) => isSqliteBusy(error),
								)
							)
								sqliteBusy += 1;
						}),
					),
				);
			});
		},
		async close() {
			if (closed) return pending;
			closed = true;
			clearInterval(timer);
			eventLoop.disable();
			await flush();
			if (contentionMetrics === metrics) contentionMetrics = undefined;
		},
	};
	return metrics;
}

export let contentionMetrics:
	| ReturnType<typeof makeContentionMetrics>
	| undefined;

export function startContentionMetrics() {
	const file = process.env["CONDUIT_CONTENTION_METRICS"];
	if (!file) return undefined;
	contentionMetrics = makeContentionMetrics(file);
	return contentionMetrics;
}
