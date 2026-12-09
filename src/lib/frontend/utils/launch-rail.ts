import type { SystemMessage } from "../types.js";
import type { Turn } from "./turns.js";

export type LaunchStepStatus =
	| "pending"
	| "running"
	| "done"
	| "failed"
	| "none";

export interface LaunchStep {
	readonly id: "worktree" | "setup" | "agent";
	readonly title: string;
	readonly status: LaunchStepStatus;
	readonly startedAt?: number | undefined;
	readonly endedAt?: number | undefined;
	readonly caption?: string | undefined;
}

export interface LaunchRail {
	readonly steps: readonly LaunchStep[];
	/** The setup step's output: its latest lines while it runs, all of it when it fails, since the rail replaces its notice. */
	readonly tail: readonly string[];
	/** Set once the agent's first output lands; the rail then folds into one row. */
	readonly done?:
		| {
				readonly branch?: string | undefined;
				readonly totalMs?: number | undefined;
				readonly setupFailed: boolean;
		  }
		| undefined;
}

const TAIL_LINES = 4;

/**
 * A new-worktree launch as three steps. Before the server places the send,
 * only `startedAt` (the click) is known; `readyAt` arrives with the session.
 */
export function launchRail(launch: {
	readonly startedAt: number;
	readonly readyAt?: number | undefined;
	readonly branch?: string | undefined;
	readonly agent: string;
	/** The session's setup notice; absent means no script ran (yet). */
	readonly setup?: SystemMessage | undefined;
	/** The launching turn, once the server placed it. */
	readonly turn?: Turn | undefined;
	/** The worktree could not be made: the launch stops at its first step. */
	readonly failed?: { readonly at: number; readonly error: string } | undefined;
}): LaunchRail {
	const { startedAt, readyAt, setup, turn } = launch;
	const state = setup?.setup;
	const lines = (setup?.setupOutput ?? "")
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "");
	const setupFailed =
		state?.status === "failed" || state?.status === "timed_out";
	const setupStep: LaunchStep = !state
		? readyAt === undefined
			? { id: "setup", title: "Run setup script", status: "pending" }
			: {
					id: "setup",
					title: "Run setup script",
					status: "none",
					caption: "No setup script",
				}
		: {
				id: "setup",
				title: "Run setup script",
				status:
					state.status === "running"
						? "running"
						: state.status === "succeeded"
							? "done"
							: setupFailed
								? "failed"
								: "none",
				startedAt: setup?.createdAt,
				endedAt: setup?.completedAt,
				caption:
					state.status === "running"
						? lines.length === 0
							? "Starting"
							: undefined
						: state.status === "succeeded"
							? "Exited 0"
							: state.status === "timed_out"
								? "Timed out"
								: state.status === "failed"
									? state.exitCode !== undefined
										? `Exited with ${state.exitCode}`
										: (state.message ?? "Failed")
									: (state.message ?? "Skipped"),
			};
	// Claude waits on setup, so its start is setup's end, or the worktree's when none ran.
	const agentFrom =
		readyAt === undefined || setupStep.status === "running"
			? undefined
			: state
				? setup?.completedAt
				: readyAt;
	const firstOutputAt = turn ? firstOutput(turn) : undefined;
	const answered = firstOutputAt !== undefined;
	const ended =
		!answered &&
		turn !== undefined &&
		(turn.segments.some((segment) => segment.end !== undefined) ||
			turn.notices.some((notice) => notice.variant === "error"));
	const agentTitle = `Start ${launch.agent}`;
	const agentStep: LaunchStep = answered
		? {
				id: "agent",
				title: agentTitle,
				status: "done",
				startedAt: agentFrom,
				endedAt: firstOutputAt.at,
			}
		: ended
			? {
					id: "agent",
					title: agentTitle,
					status: "failed",
					startedAt: agentFrom,
					caption: `${launch.agent} stopped before replying`,
				}
			: agentFrom !== undefined
				? {
						id: "agent",
						title: agentTitle,
						status: "running",
						startedAt: agentFrom,
						caption: "Waiting for the first reply",
					}
				: { id: "agent", title: agentTitle, status: "pending" };
	return {
		steps: [
			launch.failed
				? {
						id: "worktree",
						title: "Create worktree",
						status: "failed",
						startedAt,
						endedAt: launch.failed.at,
						caption: launch.failed.error,
					}
				: readyAt === undefined
					? {
							id: "worktree",
							title: "Create worktree",
							status: "running",
							startedAt,
							caption: "Creating a branch and checkout",
						}
					: {
							id: "worktree",
							title: "Create worktree",
							status: "done",
							startedAt,
							endedAt: readyAt,
							caption: launch.branch,
						},
			setupStep,
			agentStep,
		],
		tail:
			setupStep.status === "running"
				? lines.slice(-TAIL_LINES)
				: setupStep.status === "failed"
					? lines
					: [],
		...(answered && {
			done: {
				branch: launch.branch,
				totalMs:
					firstOutputAt.at === undefined
						? undefined
						: firstOutputAt.at - startedAt,
				setupFailed,
			},
		}),
	};
}

/** The launching turn's first activity or reply; `at` is absent for unstamped parts. */
function firstOutput(turn: Turn): { at: number | undefined } | undefined {
	for (const segment of turn.segments) {
		const part = segment.activity[0] ?? segment.reply[0] ?? segment.handBack;
		if (part) return { at: part.createdAt };
	}
	return undefined;
}
