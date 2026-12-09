import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, userEvent, within } from "storybook/test";
import type {
	LaunchStep,
	LaunchRail as Rail,
} from "../../utils/launch-rail.js";
import LaunchRail from "./LaunchRail.svelte";

const meta = {
	title: "Chat/LaunchRail",
	component: LaunchRail,
	tags: ["autodocs"],
} satisfies Meta<typeof LaunchRail>;

export default meta;
type Story = StoryObj<typeof meta>;

// The visual harness pins Date.now, so stamps relative to it keep the elapsed times stable.
const now = Date.now();
const branch = "conduit/fix-flaky-sidebar";
const tail = [
	"Lockfile is up to date, resolution step is skipped",
	"Progress: resolved 1342, reused 1342, downloaded 0, added 1342, done",
	"dependencies: + effect 3.19.2",
	"Done in 6.1s",
];

const worktree = (readyAt?: number): LaunchStep =>
	readyAt === undefined
		? {
				id: "worktree",
				title: "Create worktree",
				status: "running",
				startedAt: now - 1_400,
				caption: "Creating a branch and checkout",
			}
		: {
				id: "worktree",
				title: "Create worktree",
				status: "done",
				startedAt: now - 14_000,
				endedAt: readyAt,
				caption: branch,
			};
const ready = worktree(now - 11_700);
const setupDone: LaunchStep = {
	id: "setup",
	title: "Run setup script",
	status: "done",
	startedAt: now - 11_600,
	endedAt: now - 3_200,
	caption: "Exited 0",
};
const setupFailed: LaunchStep = {
	...setupDone,
	status: "failed",
	caption: "Exited with 1",
};
const agentRunning: LaunchStep = {
	id: "agent",
	title: "Start Claude",
	status: "running",
	startedAt: now - 3_200,
	caption: "Waiting for the first reply",
};
const agentPending: LaunchStep = {
	id: "agent",
	title: "Start Claude",
	status: "pending",
};
const agentDone: LaunchStep = {
	id: "agent",
	title: "Start Claude",
	status: "done",
	startedAt: now - 3_200,
	endedAt: now - 1_000,
};

const rail = (steps: readonly LaunchStep[], extra?: Partial<Rail>): Rail => ({
	steps,
	tail: [],
	...extra,
});

export const WorktreeRunning: Story = {
	args: {
		rail: rail([
			worktree(),
			{ id: "setup", title: "Run setup script", status: "pending" },
			agentPending,
		]),
	},
};

export const WorktreeFailed: Story = {
	args: {
		rail: rail([
			{
				id: "worktree",
				title: "Create worktree",
				status: "failed",
				startedAt: now - 1_400,
				endedAt: now,
				caption: "Could not create worktree: branch already exists",
			},
			{ id: "setup", title: "Run setup script", status: "pending" },
			agentPending,
		]),
	},
};

export const SetupRunning: Story = {
	args: {
		rail: rail(
			[
				ready,
				{
					id: "setup",
					title: "Run setup script",
					status: "running",
					startedAt: now - 4_000,
				},
				agentPending,
			],
			{ tail: tail.slice(0, 3) },
		),
	},
};

export const AgentStarting: Story = {
	args: { rail: rail([ready, setupDone, agentRunning]) },
};

export const NoSetupScript: Story = {
	args: {
		rail: rail([
			ready,
			{
				id: "setup",
				title: "Run setup script",
				status: "none",
				caption: "No setup script",
			},
			{ ...agentRunning, startedAt: now - 11_700 },
		]),
	},
};

export const SetupFailed: Story = {
	args: { rail: rail([ready, setupFailed, agentRunning], { tail }) },
};

export const AgentFailed: Story = {
	args: {
		rail: rail([
			ready,
			setupDone,
			{
				id: "agent",
				title: "Start Claude",
				status: "failed",
				startedAt: now - 3_200,
				caption: "Claude stopped before replying",
			},
		]),
	},
};

const done = rail([ready, setupDone, agentDone], {
	done: { branch, totalMs: 13_000, setupFailed: false },
});

export const Done: Story = {
	args: { rail: done },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		expect(canvas.queryByTestId("launch-step")).toBeNull();
		expect(canvas.getByTestId("launch-rail-summary")).toHaveTextContent(
			"Worktree ready",
		);
	},
};

export const DoneExpanded: Story = {
	args: { rail: done },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const summary = canvas.getByTestId("launch-rail-summary");
		await userEvent.click(summary);
		expect(summary).toHaveAttribute("aria-expanded", "true");
		expect(canvas.getAllByTestId("launch-step")).toHaveLength(3);
	},
};

export const DoneAfterSetupFailed: Story = {
	args: {
		rail: rail([ready, setupFailed, agentDone], {
			done: { branch, totalMs: 13_000, setupFailed: true },
		}),
	},
};
