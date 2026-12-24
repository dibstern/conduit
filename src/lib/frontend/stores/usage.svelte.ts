import type {
	UsageLimitsSetting,
	UsageReading,
} from "../../contracts/limit-recovery.js";
import { DEFAULT_USAGE_LIMITS } from "../../contracts/limit-recovery.js";
import type { Immutable, SessionInfo } from "../types.js";
import {
	type PlanUsageWindow,
	planUsageWindows,
	usageDisplay,
} from "../utils/continuation.js";
import { clock } from "./clock.svelte.js";
import { getEffectiveInstanceId } from "./discovery.svelte.js";
import {
	composerAccounts,
	getDriverTraits,
	getInstanceById,
	instanceState,
} from "./instance.svelte.js";
import { routeMachine } from "./router.svelte.js";
import { sessionState } from "./session.svelte.js";

export const usageState = $state<{
	readings: readonly UsageReading[];
	limits: UsageLimitsSetting;
}>({ readings: [], limits: DEFAULT_USAGE_LIMITS });

export function viewedUsage() {
	return routeMachine()?.settings.usage ?? usageState;
}
export function usageClock() {
	return routeMachine()?.clock ?? clock;
}
export function applyUsageReadings(readings: readonly UsageReading[]): void {
	usageState.readings = readings;
}

export function applyUsageLimitsSetting(setting: UsageLimitsSetting): void {
	usageState.limits = setting;
}

/** The server publishes a session's account; drafts use the directory's default. */
export function composerAccountId(
	session: Immutable<SessionInfo> | undefined,
): string | undefined {
	return session
		? (session.accountId ?? undefined)
		: sessionState.currentId
			? undefined
			: getEffectiveInstanceId();
}

/** Include eligible accounts even before their first usage reading. */
export function orderedSettingsUsageAccounts(
	state = usageState,
	instances = instanceState.instances,
	traits = getDriverTraits,
): UsageReading[] {
	const order = state.limits.order;
	const rank = (id: string) => {
		const index = order.indexOf(id);
		return index === -1 ? order.length : index;
	};
	return instances
		.filter((instance) => instance.usageEligible)
		.sort((a, b) => rank(a.id) - rank(b.id))
		.flatMap((instance): UsageReading[] => {
			const harness = traits(instance.driver)?.usageHarness;
			if (!harness) return [];
			return [
				state.readings.find((reading) => reading.accountId === instance.id) ?? {
					accountId: instance.id,
					harness,
					status: "unknown",
					windows: [],
					readAt: 0,
					stale: false,
				},
			];
		});
}

/** The Usage rail dot and headline share the same ordered warning. */
export function usageAlert(
	accounts: readonly UsageReading[],
	warnAt: UsageLimitsSetting["warnAt"],
):
	| { level: "limited"; account: UsageReading }
	| { level: "runs_out"; account: UsageReading; window: PlanUsageWindow }
	| null {
	const limited = accounts.find(
		(account) => usageDisplay(account, warnAt, clock.now).level === "limited",
	);
	if (limited) return { level: "limited", account: limited };
	for (const kind of ["seven_day", "five_hour"] as const) {
		for (const account of accounts) {
			const window = planUsageWindows(account).find(
				(window) =>
					window.kind === kind && window.forecast?.kind === "runs_out",
			);
			if (window) return { level: "runs_out", account, window };
		}
	}
	return null;
}

/** The footer and Usage settings show the same accounts in switch order. */
export function orderedUsageAccounts(): UsageReading[] {
	const order = viewedUsage().limits.order;
	const rank = (id: string) => {
		const index = order.indexOf(id);
		return index === -1 ? order.length : index;
	};
	return viewedUsage()
		.readings.filter((reading) => {
			const instance = getInstanceById(reading.accountId);
			if (!instance) return false;
			return (
				reading.harness !== getDriverTraits(instance.driver)?.usageHarness ||
				instance.usageEligible === true
			);
		})
		.sort(
			(a, b) =>
				rank(a.accountId) - rank(b.accountId) ||
				composerAccounts().instances.findIndex(
					(instance) => instance.id === a.accountId,
				) -
					composerAccounts().instances.findIndex(
						(instance) => instance.id === b.accountId,
					),
		);
}
