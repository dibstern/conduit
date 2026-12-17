import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, userEvent, within } from "storybook/test";
import type { ProjectSetupState } from "../../../contracts/project-setup.js";
import type { LaunchStep } from "../../../contracts/session-workspace.js";
import type { SystemMessage } from "../../types.js";
import { launchRail } from "../../utils/launch-rail.js";
import LaunchRail from "./LaunchRail.svelte";

const meta = {
	title: "Chat/LaunchRail",
	component: LaunchRail,
	tags: ["autodocs"],
	args: { providerId: "claude" },
} satisfies Meta<typeof LaunchRail>;

export default meta;
type Story = StoryObj<typeof meta>;

// The visual harness pins Date.now, so stamps relative to it keep the elapsed times stable.
const now = Date.now();
const startedAt = now - 14_000;
const readyAt = now - 11_700;
const branch = "conduit/fix-flaky-sidebar";
const output = [
	"Lockfile is up to date, resolution step is skipped",
	"Progress: resolved 1342, reused 1342, downloaded 0, added 1342, done",
	"dependencies: + effect 3.19.2",
	"Done in 6.1s",
].join("\n");

const gitDone: readonly LaunchStep[] = [
	{ id: "fetch", status: "skipped" },
	{
		id: "branch",
		status: "done",
		startedAt: now - 13_900,
		endedAt: now - 13_700,
	},
	{
		id: "checkout",
		status: "done",
		startedAt: now - 13_700,
		endedAt: now - 11_900,
		percent: 100,
	},
	{ id: "submodules", status: "skipped", detail: "none" },
];
const setup = (
	state: ProjectSetupState,
	completedAt?: number,
): SystemMessage => ({
	type: "system",
	uuid: "setup",
	text: "",
	createdAt: readyAt,
	setup: state,
	setupOutput: output,
	...(completedAt !== undefined && { completedAt }),
});
const succeeded = setup(
	{ source: "daemon", status: "succeeded", exitCode: 0 },
	now - 3_200,
);
const failed = setup(
	{ source: "daemon", status: "failed", exitCode: 1 },
	now - 3_200,
);
const ready = {
	startedAt,
	readyAt,
	branch,
	agent: "Claude",
	gitSteps: gitDone,
} as const;

export const FetchRunning: Story = {
	args: {
		rail: launchRail({
			startedAt: now - 1_400,
			agent: "Claude",
			gitSteps: [
				{
					id: "fetch",
					status: "running",
					startedAt: now - 1_300,
					detail: "main",
				},
				{ id: "branch", status: "pending" },
				{ id: "checkout", status: "pending" },
				{ id: "submodules", status: "pending" },
			],
		}),
	},
};

const checkingOut = launchRail({
	startedAt: now - 4_000,
	agent: "Claude",
	gitSteps: [
		{
			id: "fetch",
			status: "done",
			startedAt: now - 3_900,
			endedAt: now - 2_600,
			detail: "main",
		},
		{
			id: "branch",
			status: "done",
			startedAt: now - 2_600,
			endedAt: now - 2_400,
		},
		{ id: "checkout", status: "running", startedAt: now - 2_400, percent: 62 },
		{ id: "submodules", status: "pending" },
	],
});

export const CheckoutRunning: Story = { args: { rail: checkingOut } };

export const CheckoutRunningExpanded: Story = {
	args: { rail: checkingOut },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const toggle = canvas.getByTestId("launch-rail-toggle");
		await userEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(canvas.getAllByTestId("launch-step")).toHaveLength(6);
	},
};

export const SetupRunning: Story = {
	args: {
		rail: launchRail({
			...ready,
			setup: {
				...setup({ source: "daemon", status: "running" }),
				setupOutput: output.split("\n").slice(0, 3).join("\n"),
			},
			script: "pnpm install",
		}),
	},
};

export const AgentStarting: Story = {
	args: { rail: launchRail({ ...ready, setup: succeeded }) },
};

export const SetupFailed: Story = {
	args: { rail: launchRail({ ...ready, setup: failed }) },
};

const done = launchRail({ ...ready, setup: succeeded, handoffAt: now - 1_000 });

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
		expect(canvas.getAllByTestId("launch-step")).toHaveLength(6);
	},
};

export const DoneAfterSetupFailed: Story = {
	args: {
		rail: launchRail({ ...ready, setup: failed, handoffAt: now - 1_000 }),
	},
};
