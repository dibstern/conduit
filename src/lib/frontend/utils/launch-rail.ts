import type { ProjectSetupState } from "../../contracts/project-setup.js";
import {
	type LaunchStep as GitStep,
	LAUNCH_STEP_IDS,
	type LaunchStepId,
	type LaunchStepStatus,
} from "../../contracts/session-workspace.js";
import type { SystemMessage } from "../types.js";

export type { LaunchStepStatus };

export interface LaunchStep {
	readonly id: LaunchStepId | "setup" | "agent";
	readonly label: string;
	readonly status: LaunchStepStatus;
	readonly detail?: string | undefined;
	readonly startedAt?: number | undefined;
	readonly endedAt?: number | undefined;
}

export interface LaunchRail {
	readonly startedAt: number;
	readonly steps: readonly LaunchStep[];
	/** The setup step's output: its latest lines while it runs, all of it once it fails, since the rail replaces its notice. */
	readonly tail: readonly string[];
	readonly state:
		| { readonly kind: "live"; readonly phrase: string }
		| { readonly kind: "failed"; readonly message: string }
		| {
				readonly kind: "done";
				readonly branch?: string | undefined;
				readonly totalMs: number;
				readonly setupFailed: boolean;
		  };
}

const TAIL_LINES = 4;

const GIT_LABELS: Record<LaunchStepId, string> = {
	fetch: "Fetch base branch",
	branch: "Create branch",
	checkout: "Check out files",
	submodules: "Init submodules",
};

/** A made worktree settles every Git step its reports left open, as when a final report is lost. */
const SETTLED: Record<LaunchStepStatus, LaunchStepStatus> = {
	pending: "done",
	running: "done",
	done: "done",
	skipped: "skipped",
	warning: "warning",
	failed: "failed",
};

type GitFrame = Omit<GitStep, "id">;

const GIT_DETAIL: Record<
	LaunchStepStatus,
	(frame: GitFrame) => string | undefined
> = {
	pending: (frame) => frame.detail,
	running: (frame) =>
		frame.percent === undefined ? frame.detail : `${frame.percent}%`,
	done: (frame) => frame.detail,
	skipped: (frame) => skipped(frame.detail),
	warning: (frame) => frame.detail,
	failed: (frame) => frame.detail,
};

const SETUP: Record<
	ProjectSetupState["status"],
	{
		readonly status: LaunchStepStatus;
		readonly detail: (state: ProjectSetupState) => string | undefined;
	}
> = {
	running: { status: "running", detail: () => undefined },
	succeeded: { status: "done", detail: () => "Exited 0" },
	timed_out: { status: "failed", detail: () => "Timed out" },
	failed: {
		status: "failed",
		detail: (state) =>
			state.exitCode === undefined
				? (state.message ?? "Failed")
				: `Exited with ${state.exitCode}`,
	},
	skipped: { status: "skipped", detail: (state) => skipped(state.message) },
};

type Phrasing = {
	readonly script?: string | undefined;
	readonly agent: string;
};

const PHRASE: Record<
	LaunchStep["id"],
	(step: LaunchStep, launch: Phrasing) => string
> = {
	fetch: (step) => `Fetching ${step.detail ?? "base branch"}…`,
	branch: () => "Creating branch…",
	checkout: (step) =>
		step.detail ? `Checking out files · ${step.detail}` : "Checking out files…",
	submodules: () => "Initializing submodules…",
	setup: (_step, launch) => `Running ${launch.script ?? "setup script"}…`,
	agent: (_step, launch) => `Starting ${launch.agent}…`,
};

/**
 * A new-worktree launch as six steps: four Git steps from the session's row
 * while it prepares, the setup script from its notice, then the agent. The agent's step
 * ends at the handoff, when the server places the launching message.
 */
export function launchRail(launch: {
	/** The click. */
	readonly startedAt: number;
	/** The worktree is made; arrives with the session. */
	readonly readyAt?: number | undefined;
	readonly branch?: string | undefined;
	readonly agent: string;
	/** The Git steps so far, from the session's row while it prepares. */
	readonly gitSteps?: readonly GitStep[] | undefined;
	/** The session's setup notice; absent means no script ran (yet). */
	readonly setup?: SystemMessage | undefined;
	/** The setup script's name, for the live phrase. */
	readonly script?: string | undefined;
	/** When the server placed the launching message: the agent has it. */
	readonly handoffAt?: number | undefined;
}): LaunchRail {
	const { startedAt, readyAt, setup, handoffAt } = launch;
	const gitSteps = gitRail(
		readyAt !== undefined,
		launch.gitSteps,
		launch.branch,
	);

	const setupStep = setup?.setup
		? scriptStep(setup, setup.setup)
		: noScriptStep(readyAt);
	const setupFailed = setupStep.status === "failed";
	// The agent waits on setup, so its start is setup's end, or the worktree's when none ran.
	const agentFrom = setup?.setup ? setup.completedAt : readyAt;
	const agentStep: LaunchStep = {
		id: "agent",
		label: `Start ${launch.agent}`,
		status:
			handoffAt !== undefined
				? "done"
				: agentFrom !== undefined && !setupFailed
					? "running"
					: "pending",
		startedAt: agentFrom,
		endedAt: handoffAt,
	};

	const steps = [...gitSteps, setupStep, agentStep];
	const lines = (setup?.setupOutput ?? "")
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "");
	const current = currentStep(steps) ?? agentStep;
	return {
		startedAt,
		steps,
		tail:
			setupStep.status === "running"
				? lines.slice(-TAIL_LINES)
				: setupFailed
					? lines
					: [],
		state:
			handoffAt !== undefined
				? {
						kind: "done",
						branch: launch.branch,
						totalMs: handoffAt - startedAt,
						setupFailed,
					}
				: setupFailed
					? {
							kind: "failed",
							message: "The setup script failed, so I haven't started.",
						}
					: { kind: "live", phrase: PHRASE[current.id](current, launch) },
	};
}

/** A preparing session's row line: its current Git step, phrased as its rail phrases it. */
export function preparingLine(
	gitSteps: readonly GitStep[] | undefined,
): string {
	const current = currentStep(gitRail(false, gitSteps));
	return current ? PHRASE[current.id](current, { agent: "" }) : "Preparing…";
}

/** The step a launch is on: the running one, else the first still to start. */
function currentStep(steps: readonly LaunchStep[]): LaunchStep | undefined {
	return (
		steps.find((step) => step.status === "running") ??
		steps.find((step) => step.status === "pending")
	);
}

/** The four Git steps, each pending until reported; a made worktree settles them. */
function gitRail(
	ready: boolean,
	reported: readonly GitStep[] = [],
	branch?: string,
): LaunchStep[] {
	// The branch step names the branch, which the session also knows.
	const unreported: Partial<Record<LaunchStepId, Partial<GitFrame>>> = {
		branch: { detail: branch },
	};
	return LAUNCH_STEP_IDS.map((id) =>
		gitStep(
			id,
			{
				status: "pending",
				...unreported[id],
				...reported.find((step) => step.id === id),
			},
			ready,
		),
	);
}

function gitStep(
	id: LaunchStepId,
	frame: GitFrame,
	ready: boolean,
): LaunchStep {
	const status = ready ? SETTLED[frame.status] : frame.status;
	return {
		id,
		label: GIT_LABELS[id],
		status,
		detail: GIT_DETAIL[status](frame),
		startedAt: frame.startedAt,
		endedAt: frame.endedAt,
	};
}

function scriptStep(
	setup: SystemMessage,
	state: ProjectSetupState,
): LaunchStep {
	const { status, detail } = SETUP[state.status];
	return {
		id: "setup",
		label: "Run setup script",
		status,
		detail: detail(state),
		startedAt: setup.createdAt,
		endedAt: setup.completedAt,
	};
}

/** Before the worktree is made a script may still run; after, none did. */
function noScriptStep(readyAt: number | undefined): LaunchStep {
	return readyAt === undefined
		? { id: "setup", label: "Run setup script", status: "pending" }
		: {
				id: "setup",
				label: "Run setup script",
				status: "skipped",
				detail: skipped("no script"),
			};
}

function skipped(detail: string | undefined): string {
	return detail ? `Skipped · ${detail}` : "Skipped";
}
