import childProcess from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { SubprocessDiagnostic } from "../../src/lib/domain/daemon/Services/subprocess.js";

export interface DaemonBudgetMeasurement {
	id: number;
	startedAtMs: number;
	durationMs: number;
	spawns: {
		command: string;
		args: readonly string[];
		cwd: string;
		atMs: number;
	}[];
	/** Every child process the daemon started, the Subprocess owner's included. */
	launches: { command: string; atMs: number }[];
	cpuMs: { user: number; system: number };
	loopDelayMs: { samples: number; p50: number; p99: number; max: number };
	subprocess: {
		spawnCount: number;
		active: number;
		queued: number;
		quietForMs: number;
	};
}

/** Runs in the isolated daemon; fixture commands never enter this channel. */
export function recordDaemonBudgetMetrics(directory: string): () => void {
	const histogram = monitorEventLoopDelay({ resolution: 10 });
	histogram.enable();
	let spawns: DaemonBudgetMeasurement["spawns"] = [];
	let launches: DaemonBudgetMeasurement["launches"] = [];
	let startedAt = performance.now();
	let cpuAtStart = process.cpuUsage();
	let lastActivityAt = startedAt;
	let owner = { spawnCount: 0, active: 0, queued: 0 };
	const metrics = channel("conduit:subprocess-metrics");
	const record = (message: unknown) => {
		const { spawn, spawnCount, active, queued } =
			message as SubprocessDiagnostic;
		owner = { spawnCount, active, queued };
		lastActivityAt = performance.now();
		if (spawn)
			spawns.push({
				...spawn,
				command: basename(spawn.command),
				atMs: performance.now() - startedAt,
			});
	};
	metrics.subscribe(record);
	const launched = channel("tracing:child_process.spawn:start");
	const recordLaunch = (message: unknown) => {
		const { options } = message as { options: { file: string } };
		launches.push({
			command: basename(options.file),
			atMs: performance.now() - startedAt,
		});
	};
	launched.subscribe(recordLaunch);
	// execFileSync never reaches the tracing channel; the daemon's are `which` and `ps`.
	const { execFileSync } = childProcess;
	Object.assign(childProcess, {
		execFileSync: (file: string, ...rest: unknown[]) => {
			recordLaunch({ options: { file } });
			return Reflect.apply(execFileSync, childProcess, [file, ...rest]);
		},
	});
	syncBuiltinESMExports();
	let previousId = -1;
	const respond = () => {
		const request: { id: number; action: "begin" | "end" | "snapshot" } =
			JSON.parse(readFileSync(join(directory, "request.json"), "utf8"));
		if (request.id === previousId) return;
		previousId = request.id;
		if (request.action === "begin") {
			spawns = [];
			launches = [];
			startedAt = performance.now();
			cpuAtStart = process.cpuUsage();
			histogram.reset();
		}
		const ms = (ns: number) => Math.round(ns / 1e3) / 1e3;
		const cpu = process.cpuUsage(cpuAtStart);
		const measurement = {
			id: request.id,
			startedAtMs: performance.timeOrigin + startedAt,
			durationMs: performance.now() - startedAt,
			spawns,
			launches,
			cpuMs: { user: cpu.user / 1e3, system: cpu.system / 1e3 },
			loopDelayMs: {
				samples: histogram.count,
				p50: histogram.count ? ms(histogram.percentile(50)) : 0,
				p99: histogram.count ? ms(histogram.percentile(99)) : 0,
				max: histogram.count ? ms(histogram.max) : 0,
			},
			subprocess: {
				...owner,
				quietForMs: performance.now() - lastActivityAt,
			},
		} satisfies DaemonBudgetMeasurement;
		writeFileSync(
			join(directory, "response.json"),
			JSON.stringify(measurement),
		);
		process.send?.({
			channel: "conduit-process-test",
			kind: "budget-snapshot",
			measurement,
		});
	};
	// Polling avoids coalesced directory watch events losing a phase boundary.
	const timer = setInterval(respond, 50);
	timer.unref();
	respond();
	return () => {
		clearInterval(timer);
		metrics.unsubscribe(record);
		launched.unsubscribe(recordLaunch);
		Object.assign(childProcess, { execFileSync });
		syncBuiltinESMExports();
		histogram.disable();
	};
}
