import {
	LAUNCH_STEP_DETAIL_MAX_LENGTH,
	type LaunchStep,
	type LaunchStepId,
} from "../contracts/session-workspace.js";

/** A launch step's new state; `detail` may be any length, the overlay clamps it. */
export type LaunchStepUpdate = Pick<
	LaunchStep,
	"status" | "percent" | "detail"
>;

/** Cut to the schema's cap without splitting a surrogate pair. */
const clampDetail = (detail: string) => {
	const text = detail.trim();
	if (text.length <= LAUNCH_STEP_DETAIL_MAX_LENGTH) return text;
	const end = LAUNCH_STEP_DETAIL_MAX_LENGTH - 1;
	const highSurrogate = /[\uD800-\uDBFF]$/.test(text.slice(0, end));
	return `${text.slice(0, highSurrogate ? end - 1 : end)}…`;
};

const isTerminal = (status: LaunchStep["status"]) =>
	status !== "pending" && status !== "running";

const applyUpdate = (
	id: LaunchStepId,
	step: LaunchStep | undefined,
	update: LaunchStepUpdate,
	now: number,
): LaunchStep => {
	const startedAt =
		step?.startedAt ?? (update.status === "running" ? now : undefined);
	return {
		id,
		status: update.status,
		...(startedAt === undefined ? {} : { startedAt }),
		...(isTerminal(update.status) ? { endedAt: now } : {}),
		...(update.percent === undefined ? {} : { percent: update.percent }),
		...(update.detail === undefined
			? {}
			: { detail: clampDetail(update.detail) }),
	};
};

const sameStep = (a: LaunchStep | undefined, b: LaunchStep) =>
	a?.status === b.status && a.percent === b.percent && a.detail === b.detail;

/**
 * Each preparing session's Git steps, as Session Launch reports them. Launch
 * progress is transient status: it is never appended, so it lives here in
 * memory, rides the session row as a Sidebar Overlay, and is gone after a
 * restart, when no launch is still preparing.
 */
export function makeSessionLaunchSteps() {
	const live = new Map<string, readonly LaunchStep[]>();
	return {
		/** Record a step's new state; true when the row's steps moved. */
		report(
			sessionId: string,
			id: LaunchStepId,
			update: LaunchStepUpdate,
			now: number,
		): boolean {
			const steps = live.get(sessionId) ?? [];
			const current = steps.find((step) => step.id === id);
			const next = applyUpdate(id, current, update, now);
			if (sameStep(current, next)) return false;
			live.set(sessionId, [...steps.filter((step) => step.id !== id), next]);
			return true;
		},
		stepsOf: (sessionId: string): readonly LaunchStep[] | undefined =>
			live.get(sessionId),
		/** Forget the session's steps once its preparation is over. */
		drop: (sessionId: string): boolean => live.delete(sessionId),
	};
}
