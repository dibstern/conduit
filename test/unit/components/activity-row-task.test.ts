import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RootTaskRun } from "../../../src/lib/contracts/root-tasks.js";
import type { ToolMessage } from "../../../src/lib/frontend/types.js";
import { partialFake } from "../../helpers/partial-fake.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";

const openTask = vi.hoisted(() => vi.fn());
const openSession = vi.hoisted(() => vi.fn());
vi.mock(
	"../../../src/lib/frontend/components/session/background-tasks.svelte.js",
	() => ({ openTask }),
);
vi.mock("../../../src/lib/frontend/stores/selection.svelte.js", () => ({
	selection: { open: openSession },
}));

import ActivityRow from "../../../src/lib/frontend/components/chat/ActivityRow.svelte";
import ToolGenericCard from "../../../src/lib/frontend/components/chat/ToolGenericCard.svelte";
import { permissionsState } from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { turnTasks } from "../../../src/lib/frontend/utils/turn-tasks.js";

const agent: ToolMessage = {
	type: "tool",
	uuid: "message/part",
	id: "part",
	name: "Task",
	status: "completed",
	input: {
		tool: "Task",
		description: "Review the router",
		prompt: "Review it",
		subagent_type: "general-purpose",
	},
	result: "Launch result",
	background: true,
	metadata: { childSessionId: "child" },
};
const agentRun = rootTaskRun("agent", "run-1", {
	toolCallId: agent.id,
	description: "Review the router",
	childSessionId: "child",
	state: "ended",
	outcome: "completed",
});
/** The row's props, with the tasks its turn card would read from the root's runs. */
const rowProps = (part: ToolMessage, ...runs: RootTaskRun[]) => ({
	part,
	tasks: turnTasks(
		{
			id: "turn",
			preface: [],
			segments: [{ activity: [part], reply: [] }],
			notices: [],
			live: false,
		},
		runs,
		Number.POSITIVE_INFINITY,
	),
});
const props = rowProps(agent, agentRun);

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
	cleanup();
	permissionsState.pendingPermissions = [];
});

describe("ActivityRow task actions", () => {
	it.each([
		{ status: "error", failed: true },
		{ status: "completed", failed: false },
		{ status: "ended", failed: false },
	] as const)("shows status $status as failed: $failed", ({
		status,
		failed,
	}) => {
		const { container } = render(ActivityRow, {
			props: {
				...props,
				tasks: rowProps(agent).tasks,
				part: {
					...agent,
					name: "Bash",
					status,
					metadata: {},
				},
			},
		});
		expect(container.querySelector(".text-error") !== null).toBe(failed);
	});

	it("opens a background agent from the primary row instead of expanding its launch result", async () => {
		const { container } = render(ActivityRow, { props });
		await fireEvent.click(
			container.querySelector("button") as HTMLButtonElement,
		);
		expect(openTask).toHaveBeenCalledWith(
			{
				id: "agent",
				sessionId: "child",
				description: "Review the router",
			},
			{ messageId: "message", partId: "part" },
		);
		expect(container.querySelector(".tool-result")).toBeNull();
	});

	it("keeps a background shell inert with no drill-in arrow", async () => {
		const { container } = render(ActivityRow, {
			props: rowProps(
				{
					...agent,
					name: "Bash",
					input: { tool: "Bash", command: "pnpm dev" },
					metadata: {},
				},
				rootTaskRun("shell", "run-1", {
					toolCallId: agent.id,
					taskType: "local_bash",
					kind: "shell",
				}),
			),
		});
		expect(
			(container.querySelector("button") as HTMLButtonElement).disabled,
		).toBe(true);
		await fireEvent.click(
			container.querySelector("button") as HTMLButtonElement,
		);
		expect(openTask).not.toHaveBeenCalled();
		expect(openSession).not.toHaveBeenCalled();
		expect(container.querySelector(".shell-detail")).toBeNull();
		expect(container.querySelector(".subagent-link")).toBeNull();
	});

	it("waits for an agent's Child Session and opens it when its id arrives", async () => {
		const { childSessionId: _, ...unlinked } = agentRun;
		const view = render(ActivityRow, {
			props: rowProps({ ...agent, metadata: {} }, unlinked),
		});
		expect(
			(view.container.querySelector("button") as HTMLButtonElement).disabled,
		).toBe(true);
		await fireEvent.click(
			view.container.querySelector("button") as HTMLButtonElement,
		);
		expect(openTask).not.toHaveBeenCalled();
		expect(view.container.querySelector(".tool-result")).toBeNull();
		await view.rerender(props);
		await fireEvent.click(
			view.container.querySelector("button") as HTMLButtonElement,
		);
		expect(openTask).toHaveBeenCalledOnce();
	});

	it.each([
		[{ state: "open" }, "running", "running"],
		[{ state: "open", checking: true }, "running", "running"],
		[{ state: "open", paused: true }, "paused", "paused"],
		[{ state: "stopping" }, "running", "stopping"],
		[{ outcome: "completed" }, "completed", "done"],
		[{ outcome: "failed" }, "failed", "failed"],
		[{ outcome: "stopped" }, "interrupted", "interrupted"],
		[
			{ outcome: "stopped", reason: "runner exited idle" },
			"interrupted",
			"interrupted: runner exited idle",
		],
		[
			{ outcome: "lost", reason: "process ended" },
			"interrupted",
			"interrupted: process ended",
		],
	] satisfies [
		Partial<RootTaskRun>,
		string,
		string,
	][])("a row the call resumed shows its run, not the call's own result: %o reads %s", (state, launch, says) => {
		const { container } = render(ActivityRow, {
			props: rowProps(
				{
					type: "tool",
					uuid: "message/resume",
					id: "resume",
					name: "SendMessage",
					status: "completed",
					input: {
						tool: "Unknown",
						name: "SendMessage",
						raw: { to: "agent", message: "Carry on" },
					},
					result: "Message queued",
				},
				{ ...agentRun, key: { taskId: "agent", runId: "run-1" } },
				{
					...agentRun,
					...state,
					key: { taskId: "agent", runId: "run-2" },
					toolCallId: "resume",
					openedAt: 2,
				},
			),
		});
		const row = container.querySelector(".tool-item");
		expect(row?.getAttribute("data-launch-state")).toBe(launch);
		expect(row?.querySelector(".tool-desc")?.textContent).toContain(
			"Review the router",
		);
		const label = row?.querySelector("button")?.getAttribute("aria-label");
		expect(label).toContain(`Review the router, ${says}`);
		expect(container.querySelector(".subagent-link")).not.toBeNull();
	});

	it.each([
		[{ state: "open" }, "running", "running"],
		[{ state: "open", paused: true }, "paused", "paused"],
		[{ state: "stopping" }, "running", "stopping"],
		[{ outcome: "completed" }, "completed", "done"],
		[{ outcome: "failed" }, "failed", "failed"],
		[
			{ outcome: "lost", reason: "process ended" },
			"interrupted",
			"interrupted: process ended",
		],
	] satisfies [
		Partial<RootTaskRun>,
		string,
		string,
	][])("a foreground agent's row shows its run's description and state, not the call's: %o reads %s", (state, launch, says) => {
		const { container } = render(ActivityRow, {
			props: rowProps(agent, {
				...agentRun,
				...state,
				description: "Review the router, again",
				backgrounded: false,
			}),
		});
		const row = container.querySelector(".tool-item");
		expect(row?.getAttribute("data-launch-state")).toBe(launch);
		expect(row?.querySelector(".tool-desc")?.textContent).toContain(
			"Review the router, again",
		);
		expect(row?.querySelector("button")?.getAttribute("aria-label")).toContain(
			`Review the router, again, ${says}`,
		);
	});

	it("a foreground agent held on a permission ask still reads waiting", () => {
		permissionsState.pendingPermissions = [
			partialFake<(typeof permissionsState.pendingPermissions)[number]>({
				sessionId: "child",
				toolUseId: "inside",
			}),
		];
		const { container } = render(ActivityRow, {
			props: rowProps(
				{ ...agent, status: "running", createdAt: 1 },
				{ ...agentRun, state: "open", backgrounded: false },
			),
		});
		expect(container.querySelector(".tool-waiting")).not.toBeNull();
	});

	it("[hyx7k.7] a foreground agent being stopped says so beside its clock, even held on an ask", () => {
		permissionsState.pendingPermissions = [
			partialFake<(typeof permissionsState.pendingPermissions)[number]>({
				sessionId: "child",
				toolUseId: "inside",
			}),
		];
		const { container } = render(ActivityRow, {
			props: rowProps(
				{ ...agent, status: "running", createdAt: 1 },
				{ ...agentRun, state: "stopping", backgrounded: false },
			),
		});
		expect(container.querySelector(".tool-stopping")?.textContent).toBe(
			"stopping",
		);
		expect(container.querySelector(".tool-waiting")).toBeNull();
	});

	it("a foreground shell stays an ordinary step", () => {
		const { container } = render(ActivityRow, {
			props: rowProps(
				{
					...agent,
					name: "Bash",
					input: { tool: "Bash", command: "pnpm dev" },
					metadata: {},
				},
				rootTaskRun("shell", "run-1", {
					toolCallId: agent.id,
					taskType: "local_bash",
					kind: "shell",
					description: "Start the server",
					backgrounded: false,
				}),
			),
		});
		const row = container.querySelector(".tool-item");
		expect(row?.hasAttribute("data-launch-state")).toBe(false);
		expect(row?.querySelector(".tool-desc")?.textContent).toContain("pnpm dev");
	});

	it("retains expansion and separate child navigation for foreground agents", async () => {
		const { container } = render(ActivityRow, {
			props: rowProps(agent, { ...agentRun, backgrounded: false }),
		});
		await fireEvent.click(
			container.querySelector("button") as HTMLButtonElement,
		);
		expect(container.querySelector(".tool-result")?.textContent).toContain(
			"Launch result",
		);
		await fireEvent.click(
			container.querySelector(".subagent-link") as HTMLButtonElement,
		);
		expect(openSession).toHaveBeenCalledWith("child");
		expect(openTask).not.toHaveBeenCalled();
	});
});

const liveTool: ToolMessage = {
	type: "tool",
	uuid: "codex/tool",
	id: "codex-tool",
	name: "mcp__fixture__lookup",
	status: "running",
	input: { tool: "Unknown", name: "mcp__fixture__lookup", raw: {} },
	metadata: { output: "Lookup started\n" },
};

describe("tool live output", () => {
	it("expands provider-neutral live output in an activity row and replaces it with the final result", async () => {
		const view = render(ActivityRow, {
			props: { part: liveTool },
		});
		await fireEvent.click(
			view.container.querySelector("button") as HTMLButtonElement,
		);
		expect(view.container.querySelector(".tool-result")?.textContent).toContain(
			"Lookup started",
		);
		await view.rerender({
			part: { ...liveTool, status: "completed", result: "Final lookup result" },
		});
		expect(view.container.querySelector(".tool-result")?.textContent).toContain(
			"Final lookup result",
		);
		expect(
			view.container.querySelector(".tool-result")?.textContent,
		).not.toContain("Lookup started");
	});

	it("expands provider-neutral live output in a generic tool card and updates it in place", async () => {
		const view = render(ToolGenericCard, { props: { message: liveTool } });
		await fireEvent.click(
			view.container.querySelector("button") as HTMLButtonElement,
		);
		expect(view.container.querySelector(".tool-result")?.textContent).toContain(
			"Lookup started",
		);
		await view.rerender({
			message: {
				...liveTool,
				metadata: { output: "Lookup started\nFound the record\n" },
			},
		});
		expect(view.container.querySelector(".tool-result")?.textContent).toContain(
			"Found the record",
		);
	});

	it("keeps Cursor live output visible", async () => {
		const view = render(ToolGenericCard, {
			props: {
				message: {
					...liveTool,
					metadata: {
						cursorToolType: "mcpToolCall",
						output: "Cursor lookup started\n",
					},
				},
			},
		});
		await fireEvent.click(
			view.container.querySelector("button") as HTMLButtonElement,
		);
		expect(view.container.querySelector(".tool-result")?.textContent).toContain(
			"Cursor lookup started",
		);
	});
});
