import {
	DEFAULT_AUTO_SETTLE_AFTER_DAYS,
	loadDaemonConfigResult,
} from "../../daemon/config-persistence.js";
import { DEFAULT_CONFIG_DIR } from "../../env.js";
import {
	makeRunnerTaskTable,
	type RunnerTaskTable,
} from "./runner-task-table.js";
import type { SessionOutput } from "./session-runner.js";

/** Reuse the daemon's inactivity setting without adding a runner-specific knob. */
export function makeRunnerIdleExit(
	onIdle: () => void,
	testIdleWindowMs?: number | null,
	dayMs = 86_400_000,
	autoSettleAfterDays?: number | null,
	hasHeldWork?: (ignoredTurns?: number) => boolean,
	configDir = DEFAULT_CONFIG_DIR,
	tasks: RunnerTaskTable = makeRunnerTaskTable(),
) {
	let lastActivityAt = Date.now();
	let turns = 0;
	let sdkTurnInFlight = false;
	const isQuiescent = (ignoredTurns = 0) =>
		turns <= ignoredTurns &&
		!sdkTurnInFlight &&
		!tasks.held &&
		!hasHeldWork?.(ignoredTurns);
	const timer = setInterval(
		() => {
			if (turns > 0 || sdkTurnInFlight || tasks.held || hasHeldWork?.()) return;
			let days = autoSettleAfterDays;
			// Only an older daemon can launch us without a snapshot. Keep that
			// peer's disk-based sweep until it supplies one, rather than guessing.
			if (days === undefined && testIdleWindowMs === undefined) {
				const loaded = loadDaemonConfigResult(configDir);
				if (loaded._tag === "Failure" && loaded.failure._tag !== "NotFound") {
					console.error(loaded.failure.message);
					return;
				}
				days =
					loaded._tag === "Success"
						? loaded.success.autoSettleAfterDays
						: undefined;
			}
			const idleWindowMs =
				testIdleWindowMs !== undefined
					? testIdleWindowMs
					: days === null
						? null
						: (days ?? DEFAULT_AUTO_SETTLE_AFTER_DAYS) * dayMs;
			if (
				idleWindowMs !== null &&
				Date.now() - Math.max(lastActivityAt, tasks.heldAt) >= idleWindowMs
			) {
				clearInterval(timer);
				onIdle();
			}
		},
		Math.min(60_000, Math.max(1, testIdleWindowMs ?? dayMs)),
	);
	return {
		get quiescent() {
			return isQuiescent();
		},
		isQuiescent,
		setTurnInFlight(inFlight: boolean) {
			sdkTurnInFlight = inFlight;
			lastActivityAt = Date.now();
		},
		beginTurn(days?: number | null) {
			// A rolled-back daemon omits this metadata; retain the last supplied snapshot.
			if (days !== undefined) autoSettleAfterDays = days;
			turns++;
			lastActivityAt = Date.now();
		},
		endTurn() {
			turns--;
			lastActivityAt = Date.now();
		},
		activity(output?: SessionOutput) {
			// 8.3: a published task set holds the process through the payload's table, not as activity.
			if (
				output?.type === "event" &&
				output.event.type === "evidence.tasks_snapshot"
			)
				return;
			lastActivityAt = Date.now();
		},
		close() {
			clearInterval(timer);
		},
	};
}
