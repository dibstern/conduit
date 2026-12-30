import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BackgroundTaskList from "../../../src/lib/frontend/components/session/BackgroundTaskList.svelte";
import {
	taskDrawer,
	tasksPanel,
} from "../../../src/lib/frontend/components/session/background-tasks.svelte.js";
import { sessionViewState } from "../../../src/lib/frontend/stores/session-view.svelte.js";
import { rootTaskRun } from "../../helpers/root-task-run.js";

describe("BackgroundTaskList drill-in", () => {
	beforeEach(() => {
		sessionViewState.compact = false;
		taskDrawer.task = null;
		tasksPanel.open = false;
	});
	afterEach(() => {
		cleanup();
		taskDrawer.task = null;
	});

	it("offers drill-in only after an agent's Child Session becomes available", async () => {
		const agent = rootTaskRun("agent", "run", {
			description: "Review the router",
		});
		const view = render(BackgroundTaskList, { props: { tasks: [agent] } });
		expect(
			screen.queryByRole("button", { name: "Open Review the router" }),
		).toBeNull();
		await fireEvent.click(screen.getByText(agent.description));
		expect(taskDrawer.task).toBeNull();

		await view.rerender({ tasks: [{ ...agent, childSessionId: "child" }] });
		await fireEvent.click(
			screen.getByRole("button", { name: "Open Review the router" }),
		);
		expect(taskDrawer.task?.sessionId).toBe("child");
	});

	it("keeps shells inert even if stale data still carries a Child Session id", async () => {
		render(BackgroundTaskList, {
			props: {
				tasks: [
					rootTaskRun("shell", "run", {
						taskType: "local_bash",
						description: "Run the server",
						childSessionId: "old-shell-child",
					}),
				],
			},
		});
		expect(screen.queryByRole("button")).toBeNull();
		await fireEvent.click(screen.getByText("Run the server"));
		expect(taskDrawer.task).toBeNull();
	});

	it("stops by task id without opening the child or removing the row", async () => {
		const onstop = vi.fn();
		render(BackgroundTaskList, {
			props: {
				tasks: [
					rootTaskRun("agent", "run", {
						description: "Review the router",
						childSessionId: "child",
					}),
				],
				onstop,
			},
		});
		await fireEvent.click(
			screen.getByRole("button", {
				name: "Stop background task Review the router",
			}),
		);
		expect(onstop).toHaveBeenCalledWith("agent");
		expect(taskDrawer.task).toBeNull();
		expect(screen.getByText("Review the router")).toBeTruthy();
	});

	it.each([
		true,
		false,
	])("[hyx7k.7] says a run is stopping, backgrounded %s, from its state alone", (backgrounded) => {
		const { container } = render(BackgroundTaskList, {
			props: {
				tasks: [
					rootTaskRun("agent", "run", { state: "stopping", backgrounded }),
					rootTaskRun("agent", "later", { description: "Again" }),
				],
				onstop: vi.fn(),
			},
		});
		expect(
			screen
				.getAllByTestId("background-task-stopping")
				.map((each) => each.closest("li")?.textContent?.includes("agent run")),
		).toEqual([true]);
		expect(
			screen.getByRole("button", {
				name: "Stopping background task agent run",
			}),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Stop background task Again" }),
		).toBeTruthy();
		expect(container.querySelectorAll("li")).toHaveLength(2);
	});

	it("[hyx7k.7] says a run is stopping where nothing can be stopped", () => {
		render(BackgroundTaskList, {
			props: { tasks: [rootTaskRun("agent", "run", { state: "stopping" })] },
		});
		expect(screen.getByTestId("background-task-stopping")).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("offers no stop for an agent its caller waits on: its turn's Stop ends it", () => {
		render(BackgroundTaskList, {
			props: {
				tasks: [rootTaskRun("agent", "run", { backgrounded: false })],
				onstop: vi.fn(),
			},
		});
		expect(screen.queryByRole("button")).toBeNull();
	});
});
